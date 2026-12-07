//! Extension process host: spawn + handshake/ping/shutdown over NDJSON JSON-RPC.

use super::rpc::{JsonRpcStdioClient, RpcError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
/// Bound of the stderr diagnostic tail (#2023) — diagnostics, not a log sink.
const STDERR_TAIL_LINES: usize = 200;
/// A single overlong stderr line is cut here (char-boundary safe) so one
/// chatty write cannot inflate the ring buffer's memory.
const STDERR_MAX_LINE: usize = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionSessionInfo {
    pub session_id: String,
    pub extension_id: String,
    pub protocol_version: Value,
    pub executable: String,
}

/// How an extension session's child process ended during `stop` (#2134):
/// a distinguishable state — «did not answer in time and was killed» must
/// not read the same as «exited by itself».
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum ExtensionStopOutcome {
    /// The child exited by itself within the shutdown budget.
    Exited,
    /// The child did not exit in time and was killed.
    Killed,
}

struct LiveSession {
    info: ExtensionSessionInfo,
    child: Child,
    rpc: Arc<JsonRpcStdioClient>,
    /// Bounded tail of the child's stderr, fed by the drain task (#2023).
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    /// The drain task's handle: a grandchild process can inherit the stderr
    /// fd and keep the read alive after the child exits, so `stop` aborts it
    /// instead of waiting for EOF that may never come (#2023 review).
    drain: tokio::task::JoinHandle<()>,
}

/// In-process registry of running extension sessions.
#[derive(Default)]
pub struct ExtensionHost {
    sessions: Mutex<HashMap<String, LiveSession>>,
}

impl ExtensionHost {
    pub fn new() -> Self {
        Self::default()
    }

    /// Spawn `executable` with `args`, run `system.handshake`, return session info.
    pub async fn start(
        &self,
        session_id: String,
        executable: PathBuf,
        args: Vec<String>,
        handshake_params: Value,
    ) -> Result<ExtensionSessionInfo, String> {
        {
            let guard = self.sessions.lock().await;
            if guard.contains_key(&session_id) {
                return Err(format!("extension session already running: {session_id}"));
            }
        }

        let mut child = Command::new(&executable)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("spawn extension process: {e}"))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "extension stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "extension stdout unavailable".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "extension stderr unavailable".to_string())?;

        // Drain the stderr pipe into a bounded ring buffer: an unread pipe
        // fills (~64K) and a chatty extension then blocks mid-write, stalling
        // every RPC behind its timeout — the session is alive but dead in
        // practice (#2023). The task ends on child exit (EOF) or kill.
        let stderr_tail: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_LINES)));
        let drain = {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf: Vec<u8> = Vec::with_capacity(STDERR_MAX_LINE + 1);
                loop {
                    buf.clear();
                    // `take` caps the READ in bytes: one gigantic line cannot
                    // inflate the allocation (security review on #2023). A cut
                    // mid-character decodes lossily; the remainder continues
                    // as the next entry.
                    match (&mut reader)
                        .take(STDERR_MAX_LINE as u64)
                        .read_until(b'\n', &mut buf)
                        .await
                    {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buf)
                                .trim_end_matches(['\n', '\r'])
                                .to_owned();
                            let mut ring = tail.lock().await;
                            if ring.len() >= STDERR_TAIL_LINES {
                                ring.pop_front();
                            }
                            ring.push_back(line);
                        }
                    }
                }
            })
        };

        let rpc = Arc::new(JsonRpcStdioClient::new(stdin, stdout));

        let handshake = rpc
            .send_request_timeout(
                "system.handshake",
                Some(handshake_params),
                HANDSHAKE_TIMEOUT,
            )
            .await
            .map_err(|e| {
                // The session never lands in the registry — nothing would
                // abort the drain for us (the child's kill_on_drop closes
                // the pipe, but an inherited fd could keep it parked).
                drain.abort();
                format!("system.handshake failed: {e}")
            })?;

        let extension_id = handshake
            .get("extensionId")
            .or_else(|| handshake.get("pluginId"))
            .and_then(Value::as_str)
            .ok_or_else(|| {
                // Same leak concern as the handshake-failure path above: the
                // session never lands in the registry, nothing aborts the
                // drain for us. An id-less answer used to become "unknown" —
                // a missing id is now indistinguishable from nothing at all
                // only in the error (#2134).
                drain.abort();
                "system.handshake response without extensionId".to_string()
            })?
            .to_owned();
        let protocol_version = handshake
            .get("protocolVersion")
            .cloned()
            .unwrap_or(json!(1));

        let info = ExtensionSessionInfo {
            session_id: session_id.clone(),
            extension_id,
            protocol_version,
            executable: executable.display().to_string(),
        };

        let mut guard = self.sessions.lock().await;
        guard.insert(
            session_id,
            LiveSession {
                info: info.clone(),
                child,
                rpc,
                stderr_tail,
                drain,
            },
        );
        Ok(info)
    }

    /// Recent stderr lines captured from the extension process, oldest first
    /// — bounded diagnostics for the UI/dev console (#2023).
    pub async fn stderr_tail(&self, session_id: &str) -> Vec<String> {
        let guard = self.sessions.lock().await;
        match guard.get(session_id) {
            Some(session) => session.stderr_tail.lock().await.iter().cloned().collect(),
            None => Vec::new(),
        }
    }

    pub async fn call(
        &self,
        session_id: &str,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, String> {
        let rpc = {
            let guard = self.sessions.lock().await;
            let session = guard
                .get(session_id)
                .ok_or_else(|| format!("unknown extension session: {session_id}"))?;
            Arc::clone(&session.rpc)
        };
        rpc.send_request(method, params)
            .await
            .map_err(|e: RpcError| e.message)
    }

    pub async fn ping(&self, session_id: &str) -> Result<Value, String> {
        self.call(session_id, "system.ping", None).await
    }

    pub async fn stop(&self, session_id: &str) -> Result<ExtensionStopOutcome, String> {
        let mut session = {
            let mut guard = self.sessions.lock().await;
            guard
                .remove(session_id)
                .ok_or_else(|| format!("unknown extension session: {session_id}"))?
        };

        let _ = session
            .rpc
            .send_request_timeout("system.shutdown", None, SHUTDOWN_TIMEOUT)
            .await;
        session.rpc.close().await;

        // The kill-on-timeout path reports `Killed` instead of passing for
        // a clean exit — the UI can tell the user what happened (#2134).
        let outcome = match tokio::time::timeout(SHUTDOWN_TIMEOUT, session.child.wait()).await {
            Ok(Ok(_)) => Ok(ExtensionStopOutcome::Exited),
            Ok(Err(e)) => Err(format!("wait for extension exit: {e}")),
            Err(_) => {
                let _ = session.child.kill().await;
                Ok(ExtensionStopOutcome::Killed)
            }
        };
        // The child is gone; abort the drain even if an inherited stderr fd
        // (grandchild process) would keep it parked on read (#2023 review).
        session.drain.abort();
        outcome
    }

    pub async fn list(&self) -> Vec<ExtensionSessionInfo> {
        let guard = self.sessions.lock().await;
        guard.values().map(|s| s.info.clone()).collect()
    }
}
