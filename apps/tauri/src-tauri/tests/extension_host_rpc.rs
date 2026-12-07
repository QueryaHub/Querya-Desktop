//! Echo extension round-trip against the NDJSON JSON-RPC host (#1903).

use querya_desktop_tauri_lib::ExtensionHost;
use serde_json::json;
use std::path::PathBuf;
use std::time::Duration;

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

    host.stop("echo-1").await.expect("stop");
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
