//! Stdio → loopback bridge for external MCP clients (`querya-mcp`).

use super::endpoint::McpEndpoint;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

/// Message when Querya Desktop is not reachable (Flutter parity).
pub const APP_NOT_RUNNING: &str = "Querya Desktop is not running or its MCP server is off. Start Querya Desktop and enable the MCP server in Settings, then retry.";

/// Forward stdin/stdout to the running Querya MCP host.
///
/// Returns the process exit code (0 = clean, 1 = unavailable / lost).
pub async fn run_shim(endpoint_file: Option<PathBuf>) -> i32 {
    let path = endpoint_file.unwrap_or_else(McpEndpoint::default_path);
    let endpoint = match McpEndpoint::read_strict(&path) {
        Ok(Some(ep)) => ep,
        Ok(None) => {
            eprintln!(
                "querya-mcp: {APP_NOT_RUNNING} (endpoint: {})",
                path.display()
            );
            return answer_unavailable().await;
        }
        // #2687: a corrupt endpoint file is a distinct outcome from
        // "not running" — say so instead of printing the same message.
        Err(e) => {
            eprintln!(
                "querya-mcp: the endpoint file is unreadable ({e}); \
                 Querya Desktop may have died mid-write (endpoint: {})",
                path.display()
            );
            return answer_unavailable().await;
        }
    };

    let connect = TcpStream::connect(("127.0.0.1", endpoint.port));
    let mut socket = match tokio::time::timeout(Duration::from_secs(3), connect).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            eprintln!(
                "querya-mcp: {APP_NOT_RUNNING} (endpoint: {}: {e})",
                path.display()
            );
            return answer_unavailable().await;
        }
        Err(_) => {
            eprintln!(
                "querya-mcp: {APP_NOT_RUNNING} (endpoint: {}: connect timed out)",
                path.display()
            );
            return answer_unavailable().await;
        }
    };

    if let Err(e) = socket.set_nodelay(true) {
        eprintln!("querya-mcp: tcp_nodelay: {e}");
    }

    if let Err(e) = socket
        .write_all(format!("{}\n", endpoint.token).as_bytes())
        .await
    {
        eprintln!("querya-mcp: connection to Querya Desktop lost: {e}");
        return 1;
    }

    let (mut sock_read, mut sock_write) = socket.into_split();
    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();

    let ended = tokio::select! {
        lost = pump_to_app(&mut stdin, &mut sock_write) => Ended::Client(lost),
        lost = pump_from_app(&mut sock_read, &mut stdout) => Ended::Socket(lost),
    };

    // #2731, two halves:
    //
    // 1. The client's stdin ended first — the app may still hold
    //    in-flight responses for requests already forwarded. The old
    //    `select!` dropped the app→client pump there and the process
    //    exited with answers sitting in the socket buffer. The drain is
    //    BOUNDED: a hung host must not hold the exit open.
    // 2. An error end now answers 1 — the docstring above promises
    //    "1 = unavailable / lost", but every error break used to fall
    //    through to the clean 0.
    let lost = match ended {
        Ended::Client(lost) => {
            let drained = tokio::time::timeout(
                DRAIN_TIMEOUT,
                pump_from_app(&mut sock_read, &mut stdout),
            )
            .await;
            match drained {
                // The socket ended on its own — an error end rides the
                // exit code; a clean EOF keeps the client's own end.
                Ok(drain_lost) => lost || drain_lost,
                // The budget ran out: the host neither answered the rest
                // nor closed. Log the truncation — the exit code stays
                // the CLIENT's end (an idle-open host is not the client's
                // loss, and a silent success hides the hang).
                Err(_) => {
                    eprintln!(
                        "querya-mcp: the {DRAIN_TIMEOUT:?} drain budget ran out — the host did not close; forwarding stopped"
                    );
                    lost
                }
            }
        }
        Ended::Socket(lost) => lost,
    };
    if lost {
        1
    } else {
        0
    }
}

/// The bounded drain budget (#2731): after the client's stdin ends,
/// in-flight app→client responses are forwarded until the socket closes
/// — or this long, when the host hangs.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// How the bridge ended: which pump finished first, and whether that end
/// was an error rather than a clean EOF.
enum Ended {
    /// The client→app pump ended (stdin EOF shut the socket's write half).
    Client(bool),
    /// The app→client pump ended (socket EOF, or a read/write error).
    Socket(bool),
}

/// Forward client→app until stdin ends; a clean EOF shuts the socket's
/// write half. Returns true when the end was an error, not a clean EOF.
async fn pump_to_app(
    stdin: &mut tokio::io::Stdin,
    sock_write: &mut tokio::net::tcp::OwnedWriteHalf,
) -> bool {
    let mut buf = vec![0u8; 65536];
    loop {
        match stdin.read(&mut buf).await {
            Ok(0) => {
                let _ = sock_write.shutdown().await;
                return false;
            }
            Ok(n) => {
                if sock_write.write_all(&buf[..n]).await.is_err() {
                    return true;
                }
            }
            Err(_) => return true,
        }
    }
}

/// Forward app→client until the socket ends. Returns true when the end
/// was an error (read or write), not a clean EOF.
async fn pump_from_app(
    sock_read: &mut tokio::net::tcp::OwnedReadHalf,
    stdout: &mut tokio::io::Stdout,
) -> bool {
    let mut buf = vec![0u8; 65536];
    loop {
        match sock_read.read(&mut buf).await {
            Ok(0) => return false,
            Ok(n) => {
                if stdout.write_all(&buf[..n]).await.is_err() {
                    return true;
                }
                let _ = stdout.flush().await;
            }
            Err(_) => return true,
        }
    }
}

async fn answer_unavailable() -> i32 {
    let stdin = BufReader::new(tokio::io::stdin());
    let mut lines = stdin.lines();
    let mut stdout = tokio::io::stdout();
    while let Ok(Some(line)) = lines.next_line().await {
        let id = serde_json::from_str::<serde_json::Value>(&line)
            .ok()
            .and_then(|v| v.get("id").cloned())
            .filter(|id| !id.is_null());
        let Some(id) = id else {
            continue;
        };
        let err = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32000, "message": APP_NOT_RUNNING }
        });
        let _ = stdout.write_all(format!("{err}\n").as_bytes()).await;
        let _ = stdout.flush().await;
    }
    1
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::{ConnectionConfig, ConnectionManager, ConnectionRegistry};
    use crate::mcp::host::McpController;
    use std::process::Stdio;
    use std::sync::Arc;
    use tokio::process::Command;

    #[test]
    fn shim_initialize_through_running_host() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }

        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-shim-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("fixture.db");
        let ep_path = dir.join("mcp-endpoint.json");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch("CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1);")
                .unwrap();
        }

        let registry = Arc::new(ConnectionRegistry::new());
        registry
            .connect(ConnectionConfig::Sqlite {
                path: db_path.to_string_lossy().into_owned(),
                id: Some("shim-sqlite".into()),
                read_only: false,
            })
            .unwrap();

        crate::connection::runtime::block_on(async {
            let ctrl = McpController::new(Arc::clone(&registry));
            let _ = ctrl.start_async(Some(ep_path.clone())).await.unwrap();

            // Prefer the built bin when available; otherwise exercise library path.
            let bin = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|d| d.join("querya-mcp")));
            let use_bin = bin.as_ref().map(|b| b.exists()).unwrap_or(false);

            let output = if use_bin {
                let mut child = Command::new(bin.unwrap())
                    .env("QUERYA_MCP_ENDPOINT", &ep_path)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .expect("spawn querya-mcp");
                let mut stdin = child.stdin.take().unwrap();
                let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"shim-test","version":"0"}}}"#;
                use tokio::io::AsyncWriteExt as _;
                stdin
                    .write_all(format!("{init}\n").as_bytes())
                    .await
                    .unwrap();
                drop(stdin);
                let out = child.wait_with_output().await.unwrap();
                String::from_utf8_lossy(&out.stdout).into_owned()
            } else {
                // Library-level: connect like the shim would.
                let endpoint = McpEndpoint::read(&ep_path).unwrap().unwrap();
                let mut socket = TcpStream::connect(("127.0.0.1", endpoint.port))
                    .await
                    .unwrap();
                socket
                    .write_all(format!("{}\n", endpoint.token).as_bytes())
                    .await
                    .unwrap();
                let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"shim-test","version":"0"}}}"#;
                socket
                    .write_all(format!("{init}\n").as_bytes())
                    .await
                    .unwrap();
                let mut reader = BufReader::new(socket);
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                line
            };

            assert!(
                output.contains("querya-desktop") || output.contains("protocolVersion"),
                "unexpected shim output: {output}"
            );
            let _ = ctrl.stop_async().await;
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2731: the client's stdin EOF must not drop in-flight app→client
    /// responses — the bounded drain forwards them before the exit. The
    /// old `select!` returned on the first direction: N requests piped at
    /// once made the loss certain (the process exited with answers still
    /// sitting in the socket buffer).
    #[test]
    fn stdin_eof_drains_in_flight_responses() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }
        // The querya-mcp bin: walk UP from the test binary's dir (deps/
        // or a build-script out-dir — CI builds --bins before the tests)
        // to the profile dir's plain-named bin; a bare `cargo test --lib`
        // run without the bin skips this.
        // Environmental failure mode (#2776): the walk-up silently accepts
        // a FOREIGN checkout's stale bin — the drain test then FAILS
        // (empty output) until `cargo build --bins` refreshes it. CI is
        // green because it builds --bins before the tests.
        let bin = std::env::current_exe().ok().and_then(|exe| {
            let mut dir = exe.parent();
            while let Some(d) = dir {
                let candidate = d.join("querya-mcp");
                if candidate.exists() {
                    return Some(candidate);
                }
                dir = d.parent();
            }
            None
        });
        let Some(bin) = bin else {
            eprintln!("skip drain test: the querya-mcp bin is not built");
            return;
        };

        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-drain-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("fixture.db");
        let ep_path = dir.join("mcp-endpoint.json");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch("CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1);")
                .unwrap();
        }

        let registry = Arc::new(ConnectionRegistry::new());
        registry
            .connect(ConnectionConfig::Sqlite {
                path: db_path.to_string_lossy().into_owned(),
                id: Some("drain-sqlite".into()),
                read_only: false,
            })
            .unwrap();

        crate::connection::runtime::block_on(async {
            let ctrl = McpController::new(Arc::clone(&registry));
            let _ = ctrl.start_async(Some(ep_path.clone())).await.unwrap();

            let mut child = Command::new(&bin)
                .env("QUERYA_MCP_ENDPOINT", &ep_path)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn querya-mcp");
            let mut stdin = child.stdin.take().unwrap();
            // 20 requests in one write, then EOF — the app answers while
            // the client's stdin is already ending.
            let mut reqs = String::new();
            for id in 1..=20 {
                reqs.push_str(&format!(
                    r#"{{"jsonrpc":"2.0","id":{id},"method":"initialize","params":{{"protocolVersion":"2025-11-25","capabilities":{{}},"clientInfo":{{"name":"shim-test","version":"0"}}}}}}"#
                ));
                reqs.push('\n');
            }
            use tokio::io::AsyncWriteExt as _;
            stdin.write_all(reqs.as_bytes()).await.unwrap();
            drop(stdin);
            let out = child.wait_with_output().await.unwrap();
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            let mut ids: Vec<i64> = text
                .lines()
                .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
                .filter_map(|v| v.get("id")?.as_i64())
                .collect();
            ids.sort_unstable();
            assert_eq!(ids, (1..=20).collect::<Vec<i64>>(), "shim output: {text}");
            let _ = ctrl.stop_async().await;
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_endpoint_is_none() {
        let missing = std::env::temp_dir().join(format!(
            "querya-mcp-missing-{}-{}.json",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        assert!(McpEndpoint::read(&missing).unwrap().is_none());
    }
}
