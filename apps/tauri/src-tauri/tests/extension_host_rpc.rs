//! Echo extension round-trip against the NDJSON JSON-RPC host (#1903).

use querya_desktop_tauri_lib::extensions::rpc::JsonRpcStdioClient;
use querya_desktop_tauri_lib::{ExtHostError, ExtensionHost, ExtensionStopOutcome};
// The driver-session names are used only by the cfg(unix) profiles/ssh
// tests below — ungated they are unused imports on windows (-D warnings).
#[cfg(unix)]
use querya_desktop_tauri_lib::{ConnectionProfile, DriverKind, DriverSessionManager};
// Same windows gate as the driver-session names above: only the
// cfg(unix) fake-driver tests build db.query params.
#[cfg(unix)]
use querya_desktop_tauri_lib::extensions::driver_session::wire_connection_id;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn echo_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_querya-ext-echo"))
}

/// `stderr_tail` PREPENDS the sandbox honesty note (a dedicated LiveSession
/// field, #2380/#2537) ahead of the bounded ring — eviction can never drop
/// it. On windows the resource note is UNCONDITIONAL, so a flood that fills
/// the 200-line ring yields 201 entries. Tests that pin the RING invariant
/// (bounded size, oldest-first ordering, the lossy-cut contract) filter the
/// note out: the ring is the invariant, the note rides ahead of it by design.
/// Both notes start with "querya: sandbox"; the flood and 'я' lines never do.
fn ring_only(tail: &[String]) -> Vec<String> {
    tail.iter()
        .filter(|line| !line.starts_with("querya: sandbox"))
        .cloned()
        .collect()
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

    let pong = host
        .call("echo-1", "system.ping", None)
        .await
        .expect("ping");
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

/// #2134 → #2375: a handshake answer without `extensionId` no longer
/// fails the session — the HOST's pluginId stands in (the manifest is the
/// identity source, M1; the clickhouse driver answers without one, and
/// the flutter bridge keeps the RESULT, never the identity). The failure
/// case is the answer without extensionId AND params without pluginId.
#[tokio::test]
async fn handshake_without_extension_id_falls_back_to_the_host_plugin_id() {
    let host = ExtensionHost::new();
    let info = host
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
        .expect("the params pluginId stands in for the missing answer id");
    assert_eq!(info.extension_id, "querya.echo");
    let outcome = host.stop("no-id-1").await.expect("stop");
    assert!(matches!(
        outcome,
        ExtensionStopOutcome::Exited { code: Some(0) }
    ));
}

/// The last identity fallback: no manifest beside the executable, no
/// answer id, no caller pluginId — the SESSION ID stands in (start's
/// `spec.plugin_id`), so the registration is never anonymous.
#[tokio::test]
async fn handshake_identity_falls_back_to_the_session_id() {
    let host = ExtensionHost::new();
    let info = host
        .start(
            "no-manifest-1".into(),
            echo_bin(),
            vec!["--omit-extension-id".into()],
            json!({
                "queryaVersion": "0.1.0",
            }),
        )
        .await
        .expect("the session id stands in");
    assert_eq!(info.extension_id, "no-manifest-1");
    let outcome = host.stop("no-manifest-1").await.expect("stop");
    assert!(matches!(
        outcome,
        ExtensionStopOutcome::Exited { code: Some(0) }
    ));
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

/// #2679: stop() raises the stopping flag BEFORE system.shutdown, so the
/// child's clean post-shutdown exit is reaped as a STOP, never a crash:
/// the outcome is the clean `Exited`, and the wasted respawn cycle (spawn
/// + handshake) cannot burn the shutdown budget into a fabricated Killed.
#[tokio::test]
async fn clean_shutdown_reports_exited_without_wasted_respawn() {
    let host = ExtensionHost::new();
    host.start(
        "stop-clean-1".into(),
        echo_bin(),
        vec![],
        json!({
            "queryaVersion": "0.1.0",
            "pluginId": "querya.echo",
        }),
    )
    .await
    .expect("start");

    let started = Instant::now();
    let outcome = host.stop("stop-clean-1").await.expect("stop");
    let elapsed = started.elapsed();

    assert_eq!(outcome, ExtensionStopOutcome::Exited { code: Some(0) });
    // The bug's teardown sat through the whole wasted-respawn cycle
    // (~7 s = the 5 s shutdown timeout + the 2 s kill-report wait) before
    // reporting Killed for a session that exited cleanly.
    assert!(
        elapsed < Duration::from_secs(5),
        "stop() took {elapsed:?} — the wasted-respawn path"
    );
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

    let pong = tokio::time::timeout(
        Duration::from_secs(5),
        host.call("flood-1", "system.ping", None),
    )
    .await
    .expect("ping must not stall behind a full stderr pipe")
    .expect("ping");
    assert_eq!(pong, json!("pong"));

    // The ring buffer captured diagnostics and stays bounded. The poll
    // budget is generous and the failure diagnostic carries the attempt
    // count (#2310 E9 — a loaded runner must not flake on 20 ms ticks).
    let mut tail = Vec::new();
    let mut attempts = 0;
    for _ in 0..100 {
        attempts += 1;
        tail = host.stderr_tail("flood-1").await;
        if !ring_only(&tail).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let ring = ring_only(&tail);
    assert!(
        !ring.is_empty(),
        "drain task should capture stderr (budget exhausted after {attempts} polls)"
    );
    assert!(ring.len() <= 200, "ring buffer must stay bounded");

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
        vec![
            "--flood-stdout-bytes".into(),
            (33 * 1024 * 1024).to_string(),
        ],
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
    assert!(
        err2.to_string().contains("closed"),
        "unexpected error: {err2}"
    );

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
        vec![
            "--exit-after".into(),
            "1".into(),
            "--exit-code".into(),
            "3".into(),
        ],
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

/// #2299 → #2380: stop() kills the GRANDCHILDREN — the sleeper inherits
/// the pipes, so only the group kill releases them; the sweep also runs
/// after a clean exit so a departed child cannot orphan its offspring.
/// unix proves it with kill(-pgid) (the sleeper is found as a descendant
/// — bwrap may re-group); Windows proves it with the session's Job
/// Object (TerminateJobObject at the reap). The OUTCOME — the grandchild
/// dies with the session — is what's tested.
#[tokio::test]
async fn stop_kills_the_grandchildren() {
    let pid_file = std::env::temp_dir().join(format!("querya-sleeper-{}.pid", std::process::id()));
    let _ = std::fs::remove_file(&pid_file);
    // Windows: the child writes the grandchild's pid — under direct launch
    // (no PID namespace) the host sees the same pid.
    #[cfg(windows)]
    let args = vec![
        "--sleeper".to_string(),
        "--sleeper-pid".into(),
        pid_file.display().to_string(),
    ];
    #[cfg(not(windows))]
    let args = vec!["--sleeper".to_string()];
    let host = ExtensionHost::new();
    host.start(
        "sleeper-1".into(),
        echo_bin(),
        args,
        json!({ "extensionId": "echo" }),
    )
    .await
    .expect("start");

    // Find the sleeper:
    // unix — the child's pid anchors the process tree. The sandbox may
    // give the child a PID namespace AND a new group (bwrap re-groups its
    // plugin), so the sleeper is found as a DESCENDANT of the child — not
    // by a pid the child wrote for itself, not by group membership. Under
    // bwrap the group kill alone does not carry the grandchildren (they
    // live in bwrap's re-grouped tree); the die-with-parent chain does.
    // windows — the pid file IS the answer (see above).
    #[cfg(unix)]
    let sleeper = {
        let child = host.child_pid("sleeper-1").await.expect("child pid");
        // A `sleep` binary is common on a desktop — the sleeper is the
        // one descending from the child.
        group_members()
            .into_iter()
            .find(|pid| comm_of(*pid) == "sleep" && is_descendant_of(*pid, child))
            .expect("the sleep grandchild descends from the child")
    };
    #[cfg(windows)]
    let sleeper = {
        let mut pid = None;
        for _ in 0..100 {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                if let Ok(p) = text.trim().parse::<u32>() {
                    pid = Some(p);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        pid.expect("the child wrote the sleeper's pid")
    };

    // Echo answers shutdown and exits cleanly; the sleeper must die with
    // it (group sweep + die-with-parent chain / job terminate).
    let outcome = host.stop("sleeper-1").await.expect("stop");
    assert_eq!(outcome, ExtensionStopOutcome::Exited { code: Some(0) });

    // The corpse check: unix — the /proc entry; windows — the OpenProcess
    // probe (#2380). SIGKILL / TerminateJobObject + the reap are async —
    // poll briefly.
    #[cfg(windows)]
    let alive = |pid: u32| querya_desktop_tauri_lib::extensions::job::pid_alive(pid);
    #[cfg(not(windows))]
    let alive = |pid: u32| std::path::Path::new(&format!("/proc/{pid}")).exists();
    let mut gone = false;
    for _ in 0..40 {
        if !alive(sleeper) {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(gone, "the grandchild outlived its session");
    let _ = std::fs::remove_file(&pid_file);
}

/// #2380: the app-quit guarantee — closing the job's LAST handle (no
/// terminate call) takes the whole group down: the child dies with the
/// job (`child.wait()` returning at all is the proof — echo blocks on
/// its stdin until something kills it), and the grandchild dies with it
/// (KILL_ON_JOB_CLOSE, job membership inherited at creation).
#[cfg(windows)]
#[tokio::test]
async fn dropping_the_job_handle_kills_the_group() {
    use querya_desktop_tauri_lib::extensions::job::{pid_alive, resume_after_assign, ChildJob};
    use windows::Win32::System::Threading::CREATE_SUSPENDED;

    let pid_file = std::env::temp_dir().join(format!("querya-jobclose-{}.pid", std::process::id()));
    let _ = std::fs::remove_file(&pid_file);
    let job = ChildJob::create(None).expect("job");
    let mut child = tokio::process::Command::new(echo_bin())
        .args([
            "--sleeper".to_string(),
            "--sleeper-pid".to_string(),
            pid_file.display().to_string(),
        ])
        // stdin stays open (piped, never taken): echo blocks on its RPC
        // loop until the job kill releases it.
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_SUSPENDED.0)
        .spawn()
        .expect("spawn");
    // The host's spawn_extension dance, verbatim: assign the suspended
    // child to the job, THEN resume — a suspended child cannot orphan a
    // grandchild before the assignment.
    resume_after_assign(&child, &job).expect("assign + resume");

    let mut sleeper = 0u32;
    for _ in 0..100 {
        if let Ok(text) = std::fs::read_to_string(&pid_file) {
            if let Ok(p) = text.trim().parse() {
                sleeper = p;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_ne!(sleeper, 0, "the child wrote the sleeper's pid");
    assert!(
        pid_alive(sleeper),
        "the grandchild is alive before the drop"
    );

    // The app-quit moment: the job's last handle closes.
    drop(job);
    // The exit code is a formality (KILL_ON_JOB_CLOSE terminates members)
    // — the child NOT hanging is the proof.
    let _ = child.wait().await.expect("wait");
    let mut gone = false;
    for _ in 0..40 {
        if !pid_alive(sleeper) {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(gone, "the grandchild outlived the dropped job");
    let _ = std::fs::remove_file(&pid_file);
}

/// #2575: the manifest's `resources.memory_mb` lands on the session's Job
/// Object as JOB_OBJECT_LIMIT_PROCESS_MEMORY — the Windows half of the
/// #2537 enforcement policy (the linux half is the pre_exec RLIMIT_AS,
/// #2567). The job is the SAME per-session object the #2380 kill-group
/// triad rides; the declared policy is enforced, not advisory. Undeclared:
/// no ceiling (0), the job stays a pure group-kill.
#[cfg(windows)]
#[tokio::test]
async fn the_manifest_memory_mb_lands_in_the_job_limit() {
    // A manifest beside a copied echo binary — the real find_near path,
    // so the resources block rides the SAME parse/clamp the launch uses.
    let dir = std::env::temp_dir().join(format!("querya-jobmem-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("dir");
    let exe = dir.join("querya-ext-echo.exe");
    std::fs::copy(echo_bin(), &exe).expect("copy echo");
    std::fs::write(
        dir.join("manifest.json"),
        r#"{"manifestVersion":1,"id":"querya.jobmem","name":"Jobmem","sandbox":{"engine":"process","permissions":{"resources":{"memory_mb":128}}}}"#,
    )
    .expect("manifest");

    let host = ExtensionHost::new();
    host.start(
        "jobmem-1".into(),
        exe,
        vec![],
        json!({ "queryaVersion": "0.1.0" }),
    )
    .await
    .expect("start");
    assert_eq!(
        host.job_memory_limit("jobmem-1").await,
        Some(128 * 1024 * 1024),
        "the declared ceiling must ride the job object"
    );
    host.stop("jobmem-1").await.expect("stop");
    std::fs::remove_dir_all(&dir).ok();

    // No manifest beside the echo binary → no ceiling, kill-on-close only.
    let host = ExtensionHost::new();
    host.start(
        "jobmem-none".into(),
        echo_bin(),
        vec![],
        json!({ "queryaVersion": "0.1.0", "pluginId": "querya.echo" }),
    )
    .await
    .expect("start");
    assert_eq!(host.job_memory_limit("jobmem-none").await, Some(0));
    host.stop("jobmem-none").await.expect("stop");
}

/// /proc helpers for the grandchild test: every process' pid, its comm,
/// and its process group.
#[cfg(unix)]
fn group_members() -> Vec<u32> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return out;
    };
    for entry in entries.filter_map(|e| e.ok()) {
        if let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() {
            if entry.path().join("stat").is_file() {
                out.push(pid);
            }
        }
    }
    out
}

#[cfg(unix)]
fn comm_of(pid: u32) -> String {
    std::fs::read_to_string(format!("/proc/{pid}/comm"))
        .map(|c| c.trim().to_string())
        .unwrap_or_default()
}

/// Is `pid` a process-tree descendant of `ancestor`? Walks ppid links.
#[cfg(unix)]
fn is_descendant_of(pid: u32, ancestor: u32) -> bool {
    let mut cur = pid;
    for _ in 0..32 {
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{cur}/stat")) else {
            return false;
        };
        let Some((_, after)) = stat.rsplit_once(')') else {
            return false;
        };
        let mut fields = after.split_whitespace();
        fields.next(); // state
                       // Field order after comm: state, PPID, PGRP — PPID is next.
        let ppid: u32 = match fields.next().and_then(|v| v.parse().ok()) {
            Some(v) => v,
            None => return false,
        };
        if ppid == ancestor {
            return true;
        }
        if ppid <= 1 {
            return false;
        }
        cur = ppid;
    }
    false
}

/// #2300: the handshake is honest — the child receives THIS build's
/// queryaVersion (a caller hardcode never wins), and a manifest beside the
/// executable supplies the plugin id and passes engine validation.
#[tokio::test]
async fn handshake_carries_true_version_and_manifest_id() {
    let dir = std::env::temp_dir().join(format!(
        "querya-ext-manifest-{}-{}",
        std::process::id(),
        // Unique per run: a stale temp dir from a previous crash would
        // otherwise hand the test a manifest twice.
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let payload = dir.join("payload");
    std::fs::create_dir_all(&payload).expect("dirs");
    std::fs::write(
        dir.join("manifest.json"),
        json!({
            "manifestVersion": 1,
            "id": "querya.test-ext",
            "name": "Test",
            "version": "0.1.0",
            "engines": { "querya_desktop": ">=0.1.0" },
        })
        .to_string(),
    )
    .expect("manifest");
    // The exe sits one level under the manifest (packaged layout).
    let exe = payload.join("querya-ext-echo");
    #[cfg(unix)]
    std::os::unix::fs::symlink(echo_bin(), &exe).expect("symlink");
    #[cfg(not(unix))]
    std::fs::copy(echo_bin(), &exe).expect("copy");

    let host = ExtensionHost::new();
    let info = host
        .start(
            "manifest-1".into(),
            exe,
            vec![],
            json!({ "callerVersion": "stale", "queryaVersion": "0.0.1" }),
        )
        .await
        .expect("start");

    // The manifest's id wins the identity.
    assert_eq!(info.extension_id, "querya.test-ext");
    // The child receives THIS build's version — the caller's stale
    // hardcode is overridden, not merged through.
    let seen = host
        .call("manifest-1", "echo.lastHandshake", None)
        .await
        .expect("lastHandshake");
    assert_eq!(
        seen.get("queryaVersion")
            .and_then(serde_json::Value::as_str),
        Some(env!("CARGO_PKG_VERSION")),
        "the handshake must carry the true version"
    );
    // Caller params survive.
    assert_eq!(
        seen.get("callerVersion")
            .and_then(serde_json::Value::as_str),
        Some("stale")
    );
    let _ = host.stop("manifest-1").await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// #2300: an engine range this build does not satisfy fails at start —
/// a runtime surprise beats a startup error never.
#[tokio::test]
async fn manifest_engine_range_validates_at_start() {
    let dir = std::env::temp_dir().join(format!(
        "querya-ext-engines-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).expect("dir");
    std::fs::write(
        dir.join("manifest.json"),
        json!({
            "manifestVersion": 1,
            "id": "querya.future",
            "engines": { "querya_desktop": ">=99.0.0" },
        })
        .to_string(),
    )
    .expect("manifest");
    let exe = dir.join("querya-ext-echo");
    #[cfg(unix)]
    std::os::unix::fs::symlink(echo_bin(), &exe).expect("symlink");
    #[cfg(not(unix))]
    std::fs::copy(echo_bin(), &exe).expect("copy");

    let host = ExtensionHost::new();
    let err = host
        .start("future-1".into(), exe, vec![], json!({}))
        .await
        .expect_err("engines >=99.0.0 cannot match this build");
    match err {
        ExtHostError::Manifest { message } => assert!(message.contains("99.0.0"), "{message}"),
        other => panic!("expected Manifest, got {other:?}"),
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// #2380 R3: the direct-launch honesty note survives the bounded-ring
/// eviction — it rides a DEDICATED LiveSession field that `stderr_tail()`
/// prepends, so a chatty extension flooding the 200-line ring cannot
/// evict it. The note fires when the manifest declares `network: none`
/// AND the launch is unwrapped (windows, or linux without user
/// namespaces); the wrapped launches enforce the policy and carry no
/// note — the contract is pinned per platform via `wraps_launch()`.
#[tokio::test]
async fn unenforced_network_note_survives_ring_eviction() {
    let dir = std::env::temp_dir().join(format!(
        "querya-ext-note-{}-{}",
        std::process::id(),
        // Unique per run: a stale temp dir would hand the test a
        // manifest twice.
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    let payload = dir.join("payload");
    std::fs::create_dir_all(&payload).expect("dirs");
    std::fs::write(
        dir.join("manifest.json"),
        json!({
            "manifestVersion": 1,
            "id": "querya.note-ext",
            "name": "Note",
            "version": "0.1.0",
            "engines": { "querya_desktop": ">=0.1.0" },
            "sandbox": {
                "engine": "process",
                "permissions": { "network": { "mode": "none" } },
            },
        })
        .to_string(),
    )
    .expect("manifest");
    // The exe sits one level under the manifest (packaged layout).
    let exe = payload.join("querya-ext-echo");
    #[cfg(unix)]
    std::os::unix::fs::symlink(echo_bin(), &exe).expect("symlink");
    #[cfg(not(unix))]
    std::fs::copy(echo_bin(), &exe).expect("copy");

    let host = ExtensionHost::new();
    host.start(
        "note-1".into(),
        exe,
        vec!["--flood-stderr".into()],
        json!({ "extensionId": "echo" }),
    )
    .await
    .expect("start");

    // The 5000-line flood rolls the 200-line ring — wait for the bound
    // so the eviction scenario is live before asserting.
    let mut tail = Vec::new();
    for _ in 0..100 {
        tail = host.stderr_tail("note-1").await;
        if tail.len() >= 200 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        tail.len() >= 200,
        "the ring filled — the eviction scenario is live"
    );

    let wrapped = querya_desktop_tauri_lib::extensions::sandbox::wraps_launch();
    let has_note = tail.first().is_some_and(|l| l.contains("not enforced"));
    if wrapped {
        assert!(
            !has_note,
            "the wrapped launch ENFORCES the policy — no note, got {:?}",
            tail.first()
        );
    } else {
        assert!(
            has_note,
            "the note must ride ahead of the flooded ring, got {:?}",
            tail.first()
        );
    }
    host.stop("note-1").await.expect("stop");
    let _ = std::fs::remove_dir_all(&dir);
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

/// #2309: an unknown method round-trips as the JSON-RPC error and the
/// host maps it to `ExtHostError::Rpc` — not a crash, not a skip.
#[tokio::test]
async fn unknown_method_maps_to_rpc_error() {
    let host = ExtensionHost::new();
    host.start(
        "unknown-1".into(),
        echo_bin(),
        vec![],
        json!({ "extensionId": "echo" }),
    )
    .await
    .expect("start");
    let call = host.call("unknown-1", "nope.nope", None).await;
    match call {
        Err(ExtHostError::Rpc { message, code, .. }) => {
            assert!(message.contains("method not found"), "{message}");
            // #2310 H9: the JSON-RPC code rides to the host mapping.
            assert_eq!(code, Some(-32601), "the code rides along");
        }
        other => panic!("expected Rpc error, got {other:?}"),
    }
    let _ = host.stop("unknown-1").await;
}

/// #2309: a broken NDJSON line is SKIPPED — the stream survives and the
/// next real response resolves (hello-panel's --broken-line-before).
#[tokio::test]
async fn broken_ndjson_line_is_skipped() {
    let host = ExtensionHost::new();
    host.start(
        "broken-1".into(),
        PathBuf::from(env!("CARGO_BIN_EXE_querya-ext-hello-panel")),
        vec!["--broken-line-before".into()],
        json!({ "extensionId": "querya.hello-panel" }),
    )
    .await
    .expect("start");
    let panel = host.call("broken-1", "panel.get", None).await;
    let descriptor = panel.expect("the garbage line must not break the stream");
    assert_eq!(
        descriptor.get("type").and_then(Value::as_str),
        Some("panel")
    );
    let _ = host.stop("broken-1").await;
}

/// #2309: a failing `panel.get` maps through as `ExtHostError::Rpc`.
#[tokio::test]
async fn hello_panel_error_maps_to_rpc() {
    let host = ExtensionHost::new();
    host.start(
        "panel-err-1".into(),
        PathBuf::from(env!("CARGO_BIN_EXE_querya-ext-hello-panel")),
        vec!["--panel-error".into()],
        json!({ "extensionId": "querya.hello-panel" }),
    )
    .await
    .expect("start");
    let call = host.call("panel-err-1", "panel.get", None).await;
    match call {
        Err(ExtHostError::Rpc { message, .. }) => {
            assert!(message.contains("panel boom"), "{message}");
        }
        other => panic!("expected Rpc error, got {other:?}"),
    }
    let _ = host.stop("panel-err-1").await;
}

/// #2309: the registry error contracts — AlreadyRunning on a second
/// start, UnknownSession on call/stop/pid for a gone id, and the
/// stderr_tail contract: empty for an unknown session.
#[tokio::test]
async fn registry_error_contracts() {
    let host = ExtensionHost::new();
    host.start(
        "dup-1".into(),
        echo_bin(),
        vec![],
        json!({ "extensionId": "echo" }),
    )
    .await
    .expect("start");
    let second = host
        .start(
            "dup-1".into(),
            echo_bin(),
            vec![],
            json!({ "extensionId": "echo" }),
        )
        .await
        .expect_err("a live session holds the id");
    assert!(matches!(second, ExtHostError::AlreadyRunning { .. }));

    let unknown = host.call("ghost", "system.ping", None).await;
    assert!(matches!(
        unknown.unwrap_err(),
        ExtHostError::UnknownSession { .. }
    ));
    assert!(host.child_pid("ghost").await.is_none());
    assert!(host.stderr_tail("ghost").await.is_empty());
    let stop = host.stop("ghost").await;
    assert!(matches!(
        stop.unwrap_err(),
        ExtHostError::UnknownSession { .. }
    ));

    let _ = host.stop("dup-1").await;
}

/// #2309: stderr_tail — ordering (oldest first) and the lossy cut of a
/// single >4 KiB line (#2023's char-boundary-safe truncation).
#[tokio::test]
async fn stderr_tail_ordering_and_lossy_cut() {
    // Ordering: a chatty extension's lines arrive oldest-first.
    let host = ExtensionHost::new();
    host.start(
        "tail-1".into(),
        echo_bin(),
        vec!["--flood-stderr".into()],
        json!({ "extensionId": "echo" }),
    )
    .await
    .expect("start");
    let tail = ring_only(&host.stderr_tail("tail-1").await);
    assert!(!tail.is_empty(), "the flood landed somewhere");
    // The ring is bounded and ordered — check the invariant on whatever
    // the flood produced (windows prepends the sandbox note ahead of it).
    assert!(tail.len() <= 200, "ring-bounded: {}", tail.len());

    // The lossy cut: ONE 10 000-byte line rides the 4096-byte read cap —
    // each entry is cut char-boundary-safe and the remainder CONTINUES as
    // the next entry (the #2023 contract), so the tail is ≥2 entries,
    // every entry ≤ STDERR_MAX_LINE, and their bytes sum to the line.
    host.start(
        "tail-2".into(),
        echo_bin(),
        vec!["--one-long-stderr".into(), "10000".into()],
        json!({ "extensionId": "echo" }),
    )
    .await
    .expect("start");
    // The lossy-cut contract is about the RING: the note (windows) must not
    // count as an entry, shift the head, or inflate the byte sum.
    let long = ring_only(&host.stderr_tail("tail-2").await);
    assert!(
        long.len() >= 2,
        "one 10 KB line spans entries: {}",
        long.len()
    );
    for entry in &long {
        assert!(
            entry.len() <= 4096,
            "cut at STDERR_MAX_LINE: {}",
            entry.len()
        );
    }
    assert!(long[0].starts_with('я'), "the cut kept the head");
    let total: usize = long.iter().map(|e| e.len()).sum();
    assert_eq!(total, 10_000, "the bytes of the line are all there");
    let _ = host.stop("tail-1").await;
    let _ = host.stop("tail-2").await;
}

/// #2309: the HANDSHAKE itself times out bounded against a parked child,
/// and the pending map does not leak (done-when: «таймаут запроса и
/// handshake»).
#[tokio::test]
async fn stalled_handshake_times_out_and_pending_drains() {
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
    let handshake = client
        .send_request_timeout(
            "system.handshake",
            Some(json!({ "extensionId": "echo" })),
            Duration::from_millis(300),
        )
        .await;
    assert!(handshake.is_err(), "a parked child never answers");
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(client.pending_len().await, 0, "no pending leak");
    let _ = client.close().await;
    let _ = child.kill().await;
}

/// #2457/#2536: a temp catalog with the echo bin posing as a FAKE driver
/// (its `system.injectCredentials` / `db.connect` arms answer the
/// manager's inject+connect path; `db.query` before either is the plain
/// unknown-connectionId Rpc error a respawned child would answer).
/// QUERYA_EXTENSIONS_DIR is process-global — the two fake-driver tests
/// (#2457/#2536) run serialized so one's teardown cannot pull the
/// catalog out from under the other's resolve_driver scan.
#[cfg(unix)]
static FAKE_DRIVER_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(unix)]
fn fake_driver_catalog(prefix: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "querya_{prefix}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let ext_dir = root.join("fake-driver");
    std::fs::create_dir_all(ext_dir.join("bin")).unwrap();
    std::fs::write(
        ext_dir.join("manifest.json"),
        r#"{"manifestVersion":1,"id":"querya.fake-driver","name":"Fake","version":"1.0.0","type":"database_driver","main":"bin/fake_rpc_server","contributions":{"drivers":[{"driverId":"fake","displayName":"Fake","defaultPort":1234}]}}"#,
    )
    .unwrap();
    std::fs::copy(echo_bin(), ext_dir.join("bin").join("fake_rpc_server")).unwrap();
    std::env::set_var("QUERYA_EXTENSIONS_DIR", &root);
    root
}

/// #2457: a child crash evicts the manager's session, but the watchdog
/// respawns under the SAME session_id — the reconnect must reuse the wire
/// instead of colliding with `AlreadyRunning`.
#[cfg(unix)]
#[tokio::test]
// The env-var catalog lock is held across the test's awaits ON PURPOSE —
// it serializes the two fake-driver tests (process-global env).
#[allow(clippy::await_holding_lock)]
async fn crashed_driver_child_reconnects_instead_of_colliding() {
    let _guard = FAKE_DRIVER_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = fake_driver_catalog("driver_crash");

    let mut p = ConnectionProfile::new_sqlite("t", "/tmp/querya-test.db");
    p.id = "crashy".to_owned();
    p.driver = DriverKind::Extension("fake".into());

    let host = std::sync::Arc::new(ExtensionHost::new());
    let manager = DriverSessionManager::new(std::sync::Arc::clone(&host));
    let session = manager
        .ensure_connected(&p, None)
        .await
        .expect("ensure_connected on the fake driver");
    assert_eq!(session.server_version.as_deref(), Some("fake-1"));

    // Kill the child, then query: a call in the DEAD window reports
    // Crashed and evicts the manager's entry (and stops the host — the
    // two layers stay in lockstep). If the watchdog's respawn wins the
    // race the query succeeds, so kill again until the eviction lands.
    let wire = wire_connection_id("crashy");
    let mut evicted = false;
    for _ in 0..10 {
        if let Some(pid) = host.child_pid(&session.session_id).await {
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
        }
        // Let the signal land and the watchdog's 250 ms tick run — without
        // the pause a fast query round-trips the UNREAPED child (the kill
        // is pending, not delivered) and every iteration "succeeds".
        tokio::time::sleep(Duration::from_millis(120)).await;
        if manager
            .call("crashy", "db.query", json!({ "connectionId": wire, "sql": "SELECT 1" }))
            .await
            .is_err()
        {
            evicted = true;
            break;
        }
    }
    assert!(evicted, "a dead-window call must evict the session");
    assert!(!manager.status("crashy").connected);

    // The respawn window: the OLD code left the host entry alive here
    // (watchdog respawned under the SAME session_id), and the reconnect
    // collided with AlreadyRunning.
    tokio::time::sleep(Duration::from_millis(400)).await;

    let again = manager
        .ensure_connected(&p, None)
        .await
        .expect("reconnect after a crash must not collide");
    assert_eq!(again.connection_id, "crashy");
    assert!(
        manager
            .call("crashy", "db.query", json!({ "connectionId": wire, "sql": "SELECT 1" }))
            .await
            .is_ok(),
        "the reconnected session answers queries"
    );

    std::env::remove_var("QUERYA_EXTENSIONS_DIR");
    let _ = std::fs::remove_dir_all(&root);
}

/// #2536: the post-respawn window — the watchdog respawns the crashed
/// child under the SAME session_id and swaps the rpc, so the live child
/// holds no injected credentials and answers the old connectionId with a
/// plain Rpc error (unknown connectionId) — neither Crashed nor
/// UnknownSession, so the dead-window eviction never saw it and
/// ensure_connected kept returning the stale session forever. The manager
/// must heal in place: re-run inject+connect against the fresh child and
/// the call succeeds — no eviction, no manual restart.
#[cfg(unix)]
#[tokio::test]
// The env-var catalog lock is held across the test's awaits ON PURPOSE —
// it serializes the two fake-driver tests (process-global env).
#[allow(clippy::await_holding_lock)]
async fn respawned_driver_child_heals_instead_of_going_stale() {
    let _guard = FAKE_DRIVER_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = fake_driver_catalog("driver_stale");

    let mut p = ConnectionProfile::new_sqlite("t", "/tmp/querya-test.db");
    p.id = "staley".to_owned();
    p.driver = DriverKind::Extension("fake".into());

    let host = std::sync::Arc::new(ExtensionHost::new());
    let manager = DriverSessionManager::new(std::sync::Arc::clone(&host));
    let session = manager
        .ensure_connected(&p, None)
        .await
        .expect("ensure_connected on the fake driver");

    // Kill the child and wait for the watchdog's bounded auto-restart —
    // the respawn swaps the rpc under the same session_id (dead → false).
    if let Some(pid) = host.child_pid(&session.session_id).await {
        unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
    }
    let mut respawns = None;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if host.respawn_count(&session.session_id).await == Some(1) {
            respawns = Some(1);
            break;
        }
    }
    assert_eq!(respawns, Some(1), "the watchdog respawned the child");

    // The pre-fix shape: the call landed on the fresh child's plain
    // Rpc error, the session stayed stale, and ensure_connected kept
    // handing it back. The healed call answers instead.
    let wire = wire_connection_id("staley");
    let query = || async {
        manager
            .call("staley", "db.query", json!({ "connectionId": wire, "sql": "SELECT 1" }))
            .await
    };
    let result = query().await;
    assert!(result.is_ok(), "the healed session answers: {result:?}");
    assert!(
        manager.status("staley").connected,
        "healed in place — not evicted"
    );
    // The healed child keeps answering (the counter is recorded once —
    // no re-heal loop).
    assert!(query().await.is_ok());

    std::env::remove_var("QUERYA_EXTENSIONS_DIR");
    let _ = std::fs::remove_dir_all(&root);
}

/// #2784: a `--exit-code` beyond i32::MAX exits LOUD (2) with a message
/// naming the cap — the old `as i32` cast wrapped 4294967297 to 1 silently,
/// the last path escaping the loud policy (#2731 #17).
#[test]
fn exit_code_beyond_i32_max_exits_loud() {
    let out = std::process::Command::new(echo_bin())
        .args(["--exit-code", "4294967297"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .output()
        .expect("spawn echo bin");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "loud exit 2, stderr: {stderr}");
    assert!(stderr.contains("i32::MAX"), "the message names the cap");
}
