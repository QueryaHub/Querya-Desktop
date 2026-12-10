//! Echo extension round-trip against the NDJSON JSON-RPC host (#1903).

use querya_desktop_tauri_lib::extensions::rpc::JsonRpcStdioClient;
use querya_desktop_tauri_lib::{ExtHostError, ExtensionHost, ExtensionStopOutcome};
use serde_json::json;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn echo_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_querya-ext-echo"))
}

#[tokio::test]
async fn echo_extension_handshake_ping_roundtrip_shutdown() {
    let host = ExtensionHost::new();
    let info = host
        .start(
            "echo-1".into(),
            echo_bin(),
            vec![],
            json!({
                "queryaVersion": "0.1.0",
                "pluginId": "querya.echo",
            }),
        )
        .await
        .expect("start");

    assert_eq!(info.extension_id, "querya.echo");
    assert_eq!(info.protocol_version, json!(1));

    let pong = host.ping("echo-1").await.expect("ping");
    assert_eq!(pong, json!("pong"));

    let echoed = host
        .call(
            "echo-1",
            "echo.echo",
            Some(json!({ "message": "hello-from-host" })),
        )
        .await
        .expect("echo");
    assert_eq!(echoed, json!({ "message": "hello-from-host" }));

    let outcome = host.stop("echo-1").await.expect("stop");
    assert_eq!(outcome, ExtensionStopOutcome::Exited { code: Some(0) });
    assert!(host.list().await.is_empty());
}

/// #2134: a handshake answer without `extensionId` fails the session —
/// an unrecognizable answer must not masquerade as a registered one.
#[tokio::test]
async fn handshake_without_extension_id_fails() {
    let host = ExtensionHost::new();
    let err = host
        .start(
            "no-id-1".into(),
            echo_bin(),
            vec!["--omit-extension-id".into()],
            json!({
                "queryaVersion": "0.1.0",
                "pluginId": "querya.echo",
            }),
        )
        .await
        .expect_err("handshake without extensionId must fail");
    assert!(err.to_string().contains("extensionId"), "unexpected error: {err}");
    assert!(host.list().await.is_empty());
}

/// #2134: an extension that answers `system.shutdown` but stays alive is
/// killed — and `stop` reports `Killed` instead of passing for a clean exit.
#[tokio::test]
async fn ignore_shutdown_extension_is_killed_and_reported() {
    let host = ExtensionHost::new();
    let info = host
        .start(
            "stubborn-1".into(),
            echo_bin(),
            vec!["--ignore-shutdown".into()],
            json!({
                "queryaVersion": "0.1.0",
                "pluginId": "querya.echo",
            }),
        )
        .await
        .expect("start");
    assert_eq!(info.extension_id, "querya.echo");

    let outcome = host.stop("stubborn-1").await.expect("stop");
    assert_eq!(outcome, ExtensionStopOutcome::Killed);
    assert!(host.list().await.is_empty());
}

/// #2023: a chatty extension that overflows the ~64 KB stderr pipe buffer
/// must not stall RPCs — the host drains stderr into a bounded tail.
#[tokio::test]
async fn chatty_stderr_extension_stays_responsive() {
    let host = ExtensionHost::new();
    // Without a stderr reader the child blocks on its 300 KB flood BEFORE the
    // handshake, so `start` itself would time out — drain makes it pass.
    let info = host
        .start(
            "flood-1".into(),
            echo_bin(),
            vec!["--flood-stderr".into()],
            json!({
                "queryaVersion": "0.1.0",
                "pluginId": "querya.echo",
            }),
        )
        .await
        .expect("start with flooded stderr");
    assert_eq!(info.extension_id, "querya.echo");

    let pong = tokio::time::timeout(Duration::from_secs(5), host.ping("flood-1"))
        .await
        .expect("ping must not stall behind a full stderr pipe")
        .expect("ping");
    assert_eq!(pong, json!("pong"));

    // The ring buffer captured diagnostics and stays bounded.
    let mut tail = Vec::new();
    for _ in 0..50 {
        tail = host.stderr_tail("flood-1").await;
        if !tail.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!tail.is_empty(), "drain task should capture stderr");
    assert!(tail.len() <= 200, "ring buffer must stay bounded");

    host.stop("flood-1").await.expect("stop");
    assert!(host.list().await.is_empty());
}

/// #2295: a 33 MiB response line exceeds the 32 MiB cap — the host fails
/// closed with the byte-count message instead of buffering the line.
#[tokio::test]
async fn oversize_stdout_line_fails_closed() {
    let host = ExtensionHost::new();
    host.start(
        "flood-big".into(),
        echo_bin(),
        vec!["--flood-stdout-bytes".into(), (33 * 1024 * 1024).to_string()],
        json!({
            "queryaVersion": "0.1.0",
            "pluginId": "querya.echo",
        }),
    )
    .await
    .expect("start");

    let err = host
        .call("flood-big", "echo.echo", Some(json!({ "message": "hi" })))
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("max 33554432"),
        "unexpected error: {err}"
    );

    // The reader is terminal after an oversize line: the next call must
    // fail fast on the closed gate, not queue until its timeout.
    let err2 = host
        .call("flood-big", "echo.echo", Some(json!({})))
        .await
        .unwrap_err();
    assert!(err2.to_string().contains("closed"), "unexpected error: {err2}");

    host.stop("flood-big").await.expect("stop");
}

/// #2295: a 128 KiB line — above the 64 KiB off-task decode threshold,
/// under the cap — round-trips intact through the blocking-pool decode.
#[tokio::test]
async fn large_stdout_line_roundtrips() {
    let host = ExtensionHost::new();
    host.start(
        "flood-large".into(),
        echo_bin(),
        vec!["--flood-stdout-bytes".into(), (128 * 1024).to_string()],
        json!({
            "queryaVersion": "0.1.0",
            "pluginId": "querya.echo",
        }),
    )
    .await
    .expect("start");

    let result = host
        .call("flood-large", "echo.echo", Some(json!({})))
        .await
        .expect("echo");
    assert_eq!(result.as_str().map(str::len), Some(128 * 1024));

    host.stop("flood-large").await.expect("stop");
}

/// #2299: a crash-looping child is told apart from "method not found",
/// auto-restarted a bounded number of times, then EVICTED from list() —
/// and a crash that preceded stop() still reports its true outcome
/// (Crashed), never a fabricated Killed.
#[tokio::test]
async fn crashed_child_is_evicted_and_still_reports() {
    let host = ExtensionHost::new();
    host.start(
        "crash-1".into(),
        echo_bin(),
        vec!["--exit-after".into(), "1".into(), "--exit-code".into(), "3".into()],
        json!({ "extensionId": "echo" }),
    )
    .await
    .expect("start");

    // Watchdog: crash → dead → MAX_RESTARTS respawns → dead for good.
    // Each cycle costs a 250 ms tick + a spawn, so poll with a budget.
    let mut evicted = false;
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        if host.list().await.is_empty() {
            evicted = true;
            break;
        }
    }
    assert!(evicted, "a crash-looping session leaves list()");

    // The dead session is still callable — and the answer says CRASHED,
    // not "method not found".
    match host.call("crash-1", "system.ping", None).await {
        Err(ExtHostError::Crashed { .. }) => {}
        other => panic!("dead child should answer Crashed, got {other:?}"),
    }

    // And stop() on the corpse reports the crash (buffered status), not
    // the timeout kill.
    let outcome = host.stop("crash-1").await.expect("stop");
    assert!(
        matches!(outcome, ExtensionStopOutcome::Crashed { code: Some(3), .. }),
        "crash before stop reports Crashed(3), got {outcome:?}"
    );
}

/// #2299: stop() kills the GRANDCHILDREN — the sleeper inherits the pipes,
/// so only the group kill (kill(-pgid)) releases them; the sweep also runs
/// after a clean exit so a departed child cannot orphan its offspring.
#[tokio::test]
#[cfg(unix)]
async fn stop_kills_the_grandchildren() {
    let dir = std::env::temp_dir();
    let pid_path = dir.join(format!("querya-sleeper-{}.pid", std::process::id()));
    let host = ExtensionHost::new();
    host.start(
        "sleeper-1".into(),
        echo_bin(),
        vec![
            "--sleeper".into(),
            "--sleeper-pid".into(),
            pid_path.display().to_string(),
        ],
        json!({ "extensionId": "echo" }),
    )
    .await
    .expect("start");
    let sleeper: u32 = std::fs::read_to_string(&pid_path)
        .expect("sleeper pid file")
        .trim()
        .parse()
        .expect("sleeper pid");
    assert!(
        std::path::Path::new(&format!("/proc/{sleeper}")).exists(),
        "the grandchild should be running before stop"
    );

    // Echo answers shutdown and exits cleanly; the sleeper must die with
    // it through the group sweep.
    let outcome = host.stop("sleeper-1").await.expect("stop");
    assert_eq!(outcome, ExtensionStopOutcome::Exited { code: Some(0) });

    // SIGKILL + reparent-reap is async — poll briefly for the corpse.
    let mut gone = false;
    for _ in 0..20 {
        if !std::path::Path::new(&format!("/proc/{sleeper}")).exists() {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(gone, "the grandchild outlived its session");
    let _ = std::fs::remove_file(&pid_path);
}

/// #2298: a parked child (stopped reading stdin) must not hang later
/// calls — every call stays inside its budget, the WRITE phase is bounded
/// once the stdin pipe fills, and consecutive failures do not poison the
/// client (each dropped its pending entry; the stdin mutex stayed free).
#[tokio::test]
async fn stalled_child_bounds_every_call() {
    let mut child = tokio::process::Command::new(echo_bin())
        .arg("--stall-after")
        .arg("0")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn echo");
    let stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let client = JsonRpcStdioClient::new(stdin, stdout);

    let started = Instant::now();
    let r1 = client
        .send_request_timeout("system.ping", None, Duration::from_millis(300))
        .await;
    assert!(r1.is_err(), "a parked child never answers");
    // Consecutive calls stay bounded — the first failure leaked neither a
    // pending entry nor the stdin lock.
    let r2 = client
        .send_request_timeout("system.ping", None, Duration::from_millis(300))
        .await;
    assert!(r2.is_err());
    // A payload past the 64 KiB pipe on the parked child: the WRITE
    // itself blocks — the request budget bounds it (H2's scenario).
    let big = client
        .send_request_timeout(
            "echo.echo",
            Some(json!({ "x": "z".repeat(200_000) })),
            Duration::from_millis(400),
        )
        .await;
    assert!(big.is_err());
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "bounded calls finished in {:?}",
        started.elapsed()
    );
    let _ = client.close().await;
    let _ = child.kill().await;
}

/// #2298: closed-client semantics — a call after close() fails immediately
/// instead of queueing onto a dead client.
#[tokio::test]
async fn closed_client_fails_fast() {
    let mut child = tokio::process::Command::new(echo_bin())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn echo");
    let stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let client = JsonRpcStdioClient::new(stdin, stdout);

    let pong = client
        .send_request("system.ping", None)
        .await
        .expect("ping");
    assert_eq!(pong, json!("pong"));

    let _ = client.close().await;
    let after = client.send_request("system.ping", None).await;
    let err = after.expect_err("a closed client fails");
    assert!(err.message.contains("closed"), "{err}");
    let _ = child.kill().await;
}
