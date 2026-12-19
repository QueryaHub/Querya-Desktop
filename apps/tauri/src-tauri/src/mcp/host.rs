//! Loopback TCP host with token handshake (Flutter `McpSocketHost` parity).

use super::endpoint::McpEndpoint;
use super::server::QueryaMcpServer;
use crate::connection::ConnectionRegistry;
use rmcp::ServiceExt;
use serde::Serialize;
use std::io;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

/// Hard cap on concurrent MCP sessions (#2027): the host counts sessions
/// but never limited them — a stuck client loop could open sockets without
/// bound. Exceeding the cap is a clean JSON-RPC error, not an OOM.
pub(crate) const MAX_MCP_SESSIONS: usize = 8;

/// #2687: transient accept-error budget for the MCP listener, and the
/// bounded drain budget `stop_async` gives each session task (a half-open
/// client that never closes its socket is aborted, not waited forever).
const MAX_ACCEPT_RETRIES: u32 = 3;
const ACCEPT_RETRY_BACKOFF: Duration = Duration::from_millis(500);
const SESSION_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Inbound JSON-RPC messages are newline-delimited; a single message larger
/// than this is refused instead of buffered to OOM (#2027). Outbound is
/// bounded by the row/cell caps in `server.rs`.
pub(crate) const MAX_INBOUND_MESSAGE_BYTES: usize = 1024 * 1024;

/// AsyncRead wrapper counting bytes since the last newline — rmcp frames
/// JSON-RPC lines, so one over-long inbound message is refused at the byte
/// level (#2027). Outbound passes through untouched.
struct CappedLineReader<T> {
    inner: T,
    since_newline: usize,
}

impl<T: AsyncRead + Unpin> AsyncRead for CappedLineReader<T> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        match Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Ready(Ok(())) => {}
            other => return other,
        }
        let after = buf.filled().len();
        for &b in &buf.filled()[before..after] {
            if b == b'\n' {
                this.since_newline = 0;
            } else {
                this.since_newline += 1;
                if this.since_newline > MAX_INBOUND_MESSAGE_BYTES {
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "MCP message too large (> {} bytes)",
                            MAX_INBOUND_MESSAGE_BYTES
                        ),
                    )));
                }
            }
        }
        Poll::Ready(Ok(()))
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for CappedLineReader<T> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum McpStatus {
    Running {
        port: u16,
        session_count: u32,
        endpoint_path: String,
        /// The live handshake token (#2098): the UI shows / copies it and
        /// Regenerate replaces it.
        token: String,
        /// #2776 (ssh `SshTunnelInfo` twin): the accept loop died after
        /// MAX_ACCEPT_RETRIES — the port still answers from the backlog,
        /// but no session takes the connection.
        dead: bool,
        /// The first accept error that killed the loop (#2776), if any.
        error: Option<String>,
    },
    Stopped {
        endpoint_path: String,
    },
}

/// Typed MCP boundary failures — the UI can branch on `kind`, not prose
/// (#2126; ConnectionError pattern).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpError {
    /// The controller mutex was poisoned by another task.
    Poisoned,
    /// `MAX_MCP_SESSIONS` reached (#2027) — the session cap error code -32002.
    SessionLimit,
    /// The handshake token did not match the endpoint file.
    InvalidToken,
    /// `querya-mcp` shim missing or `QUERYA_MCP_SHIM` points nowhere (#2132).
    ShimMissing { message: String },
    /// Handshake line timed out, ran past the cap, or was not UTF-8.
    Handshake { message: String },
    /// Bind / local-addr / endpoint-write / serve IO.
    Io { message: String },
}

impl std::fmt::Display for McpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Poisoned => f.write_str("mcp controller lock poisoned"),
            Self::SessionLimit => f.write_str("too many MCP sessions"),
            Self::InvalidToken => f.write_str("invalid MCP token"),
            Self::ShimMissing { message } => f.write_str(message),
            Self::Handshake { message } => f.write_str(message),
            Self::Io { message } => f.write_str(message),
        }
    }
}

impl std::error::Error for McpError {}

struct RunningHost {
    port: u16,
    endpoint_path: PathBuf,
    session_count: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    /// #2292 R14: wakes the accept loop on stop — no idle polling.
    stop_notify: Arc<tokio::sync::Notify>,
    accept_task: JoinHandle<()>,
    /// #2687: live session tasks — `stop_async` joins them so the session
    /// count drains under Stopped instead of leaking a zombie that holds a
    /// MAX_MCP_SESSIONS slot.
    sessions: Arc<Mutex<Vec<JoinHandle<()>>>>,
    /// #2098: the live token, for the UI's Access-token row.
    token: String,
    /// #2776 (ssh twin): set when the accept loop dies after
    /// MAX_ACCEPT_RETRIES — `status` reports it so the UI does not claim
    /// a healthy listener while shims queue in an unaccepted backlog.
    dead: Arc<AtomicBool>,
    /// The first accept error (#2776), mirrored from `ssh_tunnel.rs`.
    last_error: Arc<Mutex<Option<String>>>,
}

/// Starts / stops the in-process MCP loopback server.
pub struct McpController {
    registry: Arc<ConnectionRegistry>,
    inner: Mutex<Option<RunningHost>>,
    /// #2098: the activity log backend — injected at setup ([`Self::set_activity`])
    /// because the profile store opens on its own thread while the
    /// controller is managed earlier. `None` records nothing (tests, the
    /// pre-setup window).
    activity: Mutex<Option<Arc<crate::profiles::ProfileStore>>>,
    /// #2098: emits `mcp-activity` after every recorded call so the
    /// Preferences pane can live-reload the log, like the Flutter
    /// controller's `calls` stream.
    emitter: Mutex<Option<tauri::AppHandle>>,
    /// Serializes `start_async` / `stop_async`: the check-then-store on
    /// `inner` must have a single owner, or two concurrent starts both
    /// pass the `is_some()` check and the loser overwrites the winner's
    /// `RunningHost` (its listener + accept task leak, `stop` kills only
    /// the survivor). The second caller waits, then observes the slot the
    /// first one filled. Same class as the Flutter fix #1563. (#2032)
    starting: tokio::sync::Mutex<()>,
}

impl McpController {
    pub fn new(registry: Arc<ConnectionRegistry>) -> Self {
        Self {
            registry,
            inner: Mutex::new(None),
            starting: tokio::sync::Mutex::new(()),
            activity: Mutex::new(None),
            emitter: Mutex::new(None),
        }
    }

    /// #2098: injects the activity store + UI emitter once the profile
    /// store has opened (setup). Poison is recovered, not propagated —
    /// the setter has no meaningful failure mode.
    pub fn set_activity(
        &self,
        store: Arc<crate::profiles::ProfileStore>,
        emitter: Option<tauri::AppHandle>,
    ) {
        *self.activity.lock().unwrap_or_else(|e| e.into_inner()) = Some(store);
        *self.emitter.lock().unwrap_or_else(|e| e.into_inner()) = emitter;
    }

    pub fn status(&self) -> Result<McpStatus, McpError> {
        let guard = self.inner.lock().map_err(|_| McpError::Poisoned)?;
        let path = McpEndpoint::default_path();
        match guard.as_ref() {
            Some(h) => Ok(McpStatus::Running {
                port: h.port,
                session_count: h.session_count.load(Ordering::SeqCst) as u32,
                endpoint_path: h.endpoint_path.display().to_string(),
                token: h.token.clone(),
                // #2776: merge the liveness flags, like ssh_tunnel's list().
                dead: h.dead.load(Ordering::SeqCst),
                error: h.last_error.lock().ok().and_then(|g| g.clone()),
            }),
            None => Ok(McpStatus::Stopped {
                endpoint_path: path.display().to_string(),
            }),
        }
    }

    /// #2098: stops and starts again with a new token; connected clients
    /// must reconnect (their `querya-mcp` reads the new endpoint file) —
    /// Flutter `McpServerController.regenerateToken` parity. A stopped
    /// host is a no-op that reports the current status (the UI disables
    /// the button then).
    pub(crate) async fn regenerate_async(&self) -> Result<McpStatus, McpError> {
        let path = {
            let guard = self.inner.lock().map_err(|_| McpError::Poisoned)?;
            guard.as_ref().map(|h| h.endpoint_path.clone())
        };
        let Some(path) = path else {
            return self.status();
        };
        self.stop_async().await?;
        self.start_async(Some(path)).await
    }

    pub fn start(&self) -> Result<McpStatus, McpError> {
        crate::connection::runtime::block_on(self.start_async(None))
    }

    pub fn stop(&self) -> Result<McpStatus, McpError> {
        crate::connection::runtime::block_on(self.stop_async())
    }

    pub(crate) async fn start_async(
        &self,
        endpoint_path: Option<PathBuf>,
    ) -> Result<McpStatus, McpError> {
        // Reserve the start: concurrent callers queue here instead of racing
        // the check-then-store below (#2032).
        let _serialize = self.starting.lock().await;

        {
            let guard = self.inner.lock().map_err(|_| McpError::Poisoned)?;
            if guard.is_some() {
                drop(guard);
                return self.status();
            }
        }

        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| McpError::Io {
                message: format!("bind MCP loopback: {e}"),
            })?;
        let port = listener
            .local_addr()
            .map_err(|e| McpError::Io {
                message: format!("MCP local addr: {e}"),
            })?
            .port();
        let token = McpEndpoint::new_token();
        let endpoint_path = endpoint_path.unwrap_or_else(McpEndpoint::default_path);
        let endpoint = McpEndpoint {
            port,
            token: token.clone(),
            pid: std::process::id(),
            version: env!("CARGO_PKG_VERSION").into(),
        };
        endpoint.write(&endpoint_path).map_err(|e| McpError::Io {
            message: format!("write MCP endpoint: {e}"),
        })?;

        let stop = Arc::new(AtomicBool::new(false));
        // #2292 R14: event-driven stop — see ssh_tunnel.rs.
        let stop_notify = Arc::new(tokio::sync::Notify::new());
        let session_count = Arc::new(AtomicUsize::new(0));
        // #2687: the live session tasks — `stop_async` joins them (bounded)
        // so the count drains under Stopped instead of leaking a zombie
        // that holds a MAX_MCP_SESSIONS slot.
        let session_tasks: Arc<Mutex<Vec<JoinHandle<()>>>> =
            Arc::new(Mutex::new(Vec::new()));
        let session_tasks_accept = Arc::clone(&session_tasks);
        let stop_flag = Arc::clone(&stop);
        let accept_notify = Arc::clone(&stop_notify);
        // #2687: the backoff sleep stays wakeable by stop.
        let accept_notify_retry = Arc::clone(&accept_notify);
        let sessions = Arc::clone(&session_count);
        // #2776 (ssh twin #2687): accept-loop observability — a dead loop
        // must not report Running with an intact endpoint file.
        let dead = Arc::new(AtomicBool::new(false));
        let last_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let accept_token = token.clone();
        let registry = Arc::clone(&self.registry);
        // #2098: the activity backend + emitter travel with every session.
        let activity = self
            .activity
            .lock()
            .map(|slot| slot.clone())
            .map_err(|_| McpError::Poisoned)?;
        let emitter = self
            .emitter
            .lock()
            .map(|slot| slot.clone())
            .map_err(|_| McpError::Poisoned)?;

        let dead_accept = Arc::clone(&dead);
        let last_error_accept = Arc::clone(&last_error);
        let accept_task = tokio::spawn(async move {
            // #2687: bounded retries on transient accept errors (#2034 pattern).
            let mut accept_fails = 0u32;
            loop {
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                tokio::select! {
                    biased;
                    _ = accept_notify.notified() => break,
                    accepted = listener.accept() => match accepted {
                        Ok((socket, _)) => {
                            accept_fails = 0;
                            let token = accept_token.clone();
                            let sessions = Arc::clone(&sessions);
                            let stop_flag = Arc::clone(&stop_flag);
                            let registry = Arc::clone(&registry);
                            let activity = activity.clone();
                            let emitter = emitter.clone();
                            let task = tokio::spawn(async move {
                                if let Err(e) = handle_connection(
                                    socket,
                                    token,
                                    sessions,
                                    stop_flag,
                                    registry,
                                    activity,
                                    emitter,
                                )
                                .await
                                {
                                    eprintln!("mcp session error: {e}");
                                }
                            });
                            // Prune finished tasks opportunistically — the
                            // vector is only joined at stop; without this a
                            // long-lived host grows it forever.
                            let mut tasks = session_tasks_accept
                                .lock()
                                .unwrap_or_else(|e| e.into_inner());
                            tasks.retain(|t| !t.is_finished());
                            tasks.push(task);
                        }
                        // #2687: transient accept failure — retry (bounded),
                        // the listener must not die on one Err.
                        Err(e) => {
                            eprintln!("mcp accept error: {e}");
                            // #2776 (ssh twin): first-wins error text +
                            // the dead flag on exhaustion — status() then
                            // reports the loop's death instead of hiding it.
                            if let Ok(mut guard) = last_error_accept.lock() {
                                if guard.is_none() {
                                    *guard = Some(format!("accept: {e}"));
                                }
                            }
                            accept_fails += 1;
                            if accept_fails >= MAX_ACCEPT_RETRIES {
                                dead_accept.store(true, Ordering::SeqCst);
                                break;
                            }
                            let _ = tokio::time::timeout(
                                ACCEPT_RETRY_BACKOFF,
                                accept_notify_retry.notified(),
                            )
                            .await;
                        }
                    },
                }
            }
        });

        let mut guard = self.inner.lock().map_err(|_| McpError::Poisoned)?;
        *guard = Some(RunningHost {
            port,
            endpoint_path: endpoint_path.clone(),
            session_count,
            stop,
            stop_notify,
            accept_task,
            sessions: session_tasks,
            token,
            dead,
            last_error,
        });
        drop(guard);
        self.status()
    }

    pub(crate) async fn stop_async(&self) -> Result<McpStatus, McpError> {
        // Same serialization as start (#2032): stopping while a start is
        // mid-flight would otherwise take the empty slot, let the start
        // finish, and leave the host running after "stop".
        let _serialize = self.starting.lock().await;
        let running = {
            let mut guard = self.inner.lock().map_err(|_| McpError::Poisoned)?;
            guard.take()
        };
        if let Some(h) = running {
            h.stop.store(true, Ordering::SeqCst);
            h.stop_notify.notify_waiters();
            h.accept_task.abort();
            let _ = McpEndpoint::clear(&h.endpoint_path);
            // #2687: drain the sessions. A session task lives until its
            // client closes the socket (read loop ends on EOF), so an idle
            // client must NOT wedge `stop`: join them concurrently with a
            // bounded budget, abort the stragglers. The count reads 0 under
            // Stopped (a half-open client's slot goes with its aborted task).
            let tasks: Vec<JoinHandle<()>> = h
                .sessions
                .lock()
                .map(|mut tasks| std::mem::take(&mut *tasks))
                .unwrap_or_default();
            if !tasks.is_empty() {
                let mut draining = Vec::with_capacity(tasks.len());
                for mut task in tasks {
                    draining.push(async move {
                        // Wait the bounded budget; abort whatever is left so
                        // stop never hangs on a half-open client.
                        let _ = tokio::time::timeout(SESSION_DRAIN_TIMEOUT, &mut task).await;
                        task.abort();
                    });
                }
                futures_util::future::join_all(draining).await;
            }
        }
        self.status()
    }
}

async fn handle_connection(
    mut socket: TcpStream,
    expected_token: String,
    session_count: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    registry: Arc<ConnectionRegistry>,
    activity: Option<Arc<crate::profiles::ProfileStore>>,
    emitter: Option<tauri::AppHandle>,
) -> Result<(), McpError> {
    if stop.load(Ordering::SeqCst) {
        return Ok(());
    }
    let line = read_handshake_line(&mut socket).await?;
    if !McpEndpoint::tokens_equal(line.trim(), &expected_token) {
        let err = serde_json::json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": {
                "code": -32001,
                "message": "Invalid Querya MCP token. Restart the MCP client."
            }
        });
        let _ = socket.write_all(format!("{err}\n").as_bytes()).await;
        let _ = socket.shutdown().await;
        return Err(McpError::InvalidToken);
    }

    // Session cap (#2027): the fetch_add is atomic per caller, so two
    // racing connections can at most transiently overshoot — each sees its
    // own `taken` and the loser releases its slot.
    let taken = session_count.fetch_add(1, Ordering::SeqCst);
    if taken + 1 > MAX_MCP_SESSIONS {
        session_count.fetch_sub(1, Ordering::SeqCst);
        let err = serde_json::json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": {
                "code": -32002,
                "message": format!(
                    "Too many MCP sessions (max {MAX_MCP_SESSIONS}). Close one and reconnect."
                )
            }
        });
        let _ = socket.write_all(format!("{err}\n").as_bytes()).await;
        let _ = socket.shutdown().await;
        return Err(McpError::SessionLimit);
    }
    let _guard = SessionGuard(session_count);

    let server = QueryaMcpServer::new(registry)
        .with_activity(activity)
        .with_emitter(emitter);
    // Inbound JSON-RPC lines are byte-capped (#2027); the handshake above
    // is already bounded by its own 4 KiB reader.
    let capped = CappedLineReader {
        inner: socket,
        since_newline: 0,
    };
    let running = server.serve(capped).await.map_err(|e| McpError::Io {
        message: format!("MCP serve failed: {e}"),
    })?;
    let _ = running.waiting().await;
    Ok(())
}

struct SessionGuard(Arc<AtomicUsize>);

impl Drop for SessionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn read_handshake_line(socket: &mut TcpStream) -> Result<String, McpError> {
    let mut buf = Vec::with_capacity(64);
    let mut byte = [0u8; 1];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(McpError::Handshake {
                message: "MCP handshake timed out".into(),
            });
        }
        tokio::time::timeout(remaining, socket.read_exact(&mut byte))
            .await
            .map_err(|_| McpError::Handshake {
                message: "MCP handshake timed out".into(),
            })?
            .map_err(|e| McpError::Handshake {
                message: format!("MCP handshake read: {e}"),
            })?;
        if byte[0] == b'\n' {
            break;
        }
        if byte[0] != b'\r' {
            buf.push(byte[0]);
        }
        if buf.len() > 4096 {
            return Err(McpError::Handshake {
                message: "MCP handshake too long".into(),
            });
        }
    }
    String::from_utf8(buf).map_err(|_| McpError::Handshake {
        message: "MCP handshake is not UTF-8".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};

    #[test]
    fn start_initialize_ping_stop() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            eprintln!("skip mcp live test (QUERYA_SKIP_MCP)");
            return;
        }

        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-host-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let ep_path = dir.join("mcp-endpoint.json");
        std::fs::create_dir_all(&dir).unwrap();

        crate::connection::runtime::block_on(async {
            let ctrl = McpController::new(Arc::new(ConnectionRegistry::new()));
            let status = ctrl
                .start_async(Some(ep_path.clone()))
                .await
                .expect("start mcp");
            let McpStatus::Running { port, .. } = status else {
                panic!("expected running status");
            };

            let endpoint = McpEndpoint::read(&ep_path).unwrap().expect("endpoint file");
            assert_eq!(endpoint.port, port);

            let mut stream = TcpStream::connect(("127.0.0.1", port))
                .await
                .expect("connect");
            stream
                .write_all(format!("{}\n", endpoint.token).as_bytes())
                .await
                .unwrap();

            let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"querya-test","version":"0.0.1"}}}"#;
            stream
                .write_all(format!("{init}\n").as_bytes())
                .await
                .unwrap();

            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .expect("init timeout")
                .expect("init read");
            let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(v["id"], 1);
            assert_eq!(
                v["result"]["serverInfo"]["name"].as_str().unwrap(),
                "querya-desktop"
            );
            assert!(v["result"]["protocolVersion"].is_string());

            let initialized = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
            reader
                .get_mut()
                .write_all(format!("{initialized}\n").as_bytes())
                .await
                .unwrap();

            let ping = r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#;
            reader
                .get_mut()
                .write_all(format!("{ping}\n").as_bytes())
                .await
                .unwrap();
            line.clear();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .expect("ping timeout")
                .expect("ping read");
            let ping_v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(ping_v["id"], 2);
            assert!(ping_v.get("result").is_some());

            let stopped = ctrl.stop_async().await.expect("stop");
            assert!(matches!(stopped, McpStatus::Stopped { .. }));
            assert!(McpEndpoint::read(&ep_path).unwrap().is_none());
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2687: a session task lives until its client closes the socket; after
    /// `stop` drained it (bounded), a start again serves a FRESH session —
    /// the drained slot is reusable and the zombie never keeps holding a
    /// MAX_MCP_SESSIONS slot.
    #[test]
    fn stop_drains_sessions_then_host_restarts() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-drain-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let ep_path = dir.join("mcp-endpoint.json");

        crate::connection::runtime::block_on(async {
            let ctrl = McpController::new(Arc::new(ConnectionRegistry::new()));
            let status = ctrl.start_async(Some(ep_path.clone())).await.expect("start");
            let McpStatus::Running { port, .. } = status else {
                panic!("expected running");
            };

            // Connect a client WITH the good token, then keep it half-open:
            // the session task parks in the read loop holding its slot.
            let endpoint = McpEndpoint::read(&ep_path).unwrap().expect("endpoint");
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
            stream
                .write_all(format!("{}\n", endpoint.token).as_bytes())
                .await
                .unwrap();
            // Wait until the session registered itself (bounded).
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            loop {
                let running = match ctrl.status() {
                    Ok(McpStatus::Running { session_count, .. }) => session_count,
                    _ => panic!("expected running"),
                };
                if running >= 1 || tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }

            // stop() must return even with the half-open client (bounded drain).
            let stopped = tokio::time::timeout(
                SESSION_DRAIN_TIMEOUT + Duration::from_secs(3),
                ctrl.stop_async(),
            )
            .await
            .expect("stop must not hang on a half-open client")
            .expect("stop");
            assert!(matches!(stopped, McpStatus::Stopped { .. }));
            drop(stream);

            // Restart: a fresh host serves again.
            let restarted = ctrl.start_async(Some(ep_path.clone())).await.expect("restart");
            assert!(matches!(restarted, McpStatus::Running { .. }));
            ctrl.stop_async().await.expect("stop2");
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_bad_token() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-bad-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let ep_path = dir.join("mcp-endpoint.json");
        std::fs::create_dir_all(&dir).unwrap();

        crate::connection::runtime::block_on(async {
            let ctrl = McpController::new(Arc::new(ConnectionRegistry::new()));
            let status = ctrl.start_async(Some(ep_path.clone())).await.unwrap();
            let McpStatus::Running { port, .. } = status else {
                panic!("expected running status");
            };
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream.write_all(b"not-the-token\n").await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(v["error"]["code"], -32001);
            let _ = ctrl.stop_async().await;
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2032: two concurrent starts must leave exactly one host — the loser
    /// waits, observes the winner's slot, and never binds/writes its own.
    #[test]
    fn concurrent_starts_reserve_one_host() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            eprintln!("skip mcp concurrent test (QUERYA_SKIP_MCP)");
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-race-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let ep1 = dir.join("ep1.json");
        let ep2 = dir.join("ep2.json");

        crate::connection::runtime::block_on(async {
            let ctrl = Arc::new(McpController::new(Arc::new(ConnectionRegistry::new())));
            let c1 = Arc::clone(&ctrl);
            let c2 = Arc::clone(&ctrl);
            let (r1, r2) = tokio::join!(
                c1.start_async(Some(ep1.clone())),
                c2.start_async(Some(ep2.clone())),
            );
            let s1 = r1.expect("first start");
            let s2 = r2.expect("second start");
            let McpStatus::Running { port: p1, .. } = &s1 else {
                panic!("first start: expected running status");
            };
            let McpStatus::Running { port: p2, .. } = &s2 else {
                panic!("second start: expected running status");
            };
            // One host: both calls report the same running port, and the
            // loser did not write its own endpoint file.
            assert_eq!(p1, p2, "both starts must report the same host");
            assert!(McpEndpoint::read(&ep1).unwrap().is_some());
            assert!(McpEndpoint::read(&ep2).unwrap().is_none());

            let stopped = ctrl.stop_async().await.expect("stop");
            assert!(matches!(stopped, McpStatus::Stopped { .. }));
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2098: Regenerate replaces the token — the status and the endpoint
    /// file carry the new one, the old token is refused, and a stopped
    /// host is a no-op (Flutter `regenerateToken` parity).
    #[test]
    fn regenerate_replaces_the_token() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-regen-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let ep_path = dir.join("mcp-endpoint.json");
        std::fs::create_dir_all(&dir).unwrap();

        crate::connection::runtime::block_on(async {
            let ctrl = McpController::new(Arc::new(ConnectionRegistry::new()));
            ctrl.start_async(Some(ep_path.clone()))
                .await
                .expect("start");
            let old_token = McpEndpoint::read(&ep_path)
                .unwrap()
                .expect("endpoint file")
                .token;

            let regenerated = ctrl.regenerate_async().await.expect("regenerate");
            let McpStatus::Running { port, token, .. } = regenerated else {
                panic!("expected a running host");
            };
            assert_ne!(token, old_token);
            assert_eq!(
                McpEndpoint::read(&ep_path)
                    .unwrap()
                    .expect("endpoint file")
                    .token,
                token
            );

            // The old token is refused by the new host.
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream
                .write_all(format!("{old_token}\n").as_bytes())
                .await
                .unwrap();
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .expect("refusal timeout")
                .unwrap();
            let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(v["error"]["code"], -32001);

            // Stopped: regenerate is a no-op that reports the status.
            ctrl.stop_async().await.expect("stop");
            let stopped = ctrl.regenerate_async().await.expect("stopped regenerate");
            assert!(matches!(stopped, McpStatus::Stopped { .. }));
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2776: pin the accept-liveness wire shape — a healthy host reports
    /// `dead: false` / `error: None`. Forcing the exhausted-retry path
    /// needs an injectable listener error; the flag wiring itself mirrors
    /// the ssh twin whose `dead_tunnel_surfaces_in_list` pins the other
    /// side.
    #[test]
    fn status_reports_accept_liveness_fields() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-liveness-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        crate::connection::runtime::block_on(async {
            let ctrl = McpController::new(Arc::new(ConnectionRegistry::new()));
            let status = ctrl
                .start_async(Some(dir.join("mcp-endpoint.json")))
                .await
                .expect("start mcp");
            let McpStatus::Running { dead, error, .. } = status else {
                panic!("expected a running host");
            };
            assert!(!dead, "a fresh host must not report a dead accept loop");
            assert!(error.is_none());
            ctrl.stop_async().await.expect("stop");
        });

        let _ = std::fs::remove_dir_all(&dir);
    }
}
