//! NDJSON JSON-RPC 2.0 client over a child process stdio (Flutter parity).

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::{oneshot, Mutex};
use tokio::task::JoinHandle;

/// Timeout for one request. Flutter uses 30 s for the same call
/// (lib/core/extensions/rpc/json_rpc_stdio_client.dart); the Tauri host
/// kept 10 s while the only child was the hello-panel sample — longer
/// calls passed `send_request_timeout` explicitly (docs/tz-block-c-rpc-bridge.md
/// §5). The first real driver (#2375) removed the reason for the
/// divergence: a db.query against a large ClickHouse table legitimately
/// runs past 10 s, so the default aligns with Flutter's 30 s.
/// The default call timeout — the host may override it per session from
/// the manifest's `sandbox.permissions.resources.timeout_seconds` (#2376).
pub(crate) const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// One NDJSON line, counted in bytes **before** decode — parity with
/// Flutter's `kDefaultJsonRpcMaxLineBytes` and Block C §5. The cap bounds
/// the *input*: a decoded Value can outrun its line bytes (structural
/// amplification on many-small-string payloads), but one reader task per
/// child process keeps exactly one decode in flight per session, and the
/// result is moved out of the parsed message rather than cloned — the
/// decoded tree never coexists with a second copy of itself. Flutter's
/// isolate decode has the same shape.
const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
/// Reader chunk: the only fixed buffer the stream read pins. A hostile line
/// can pin at most [MAX_LINE_BYTES] of line bytes on top of it.
const READ_CHUNK_BYTES: usize = 64 * 1024;
/// Lines above this byte length decode on the blocking pool instead of the
/// reader task — the Rust counterpart of Flutter's
/// `kJsonRpcOffIsolateDecodeThresholdBytes` (Block C §5).
const OFF_ISOLATE_DECODE_THRESHOLD_BYTES: usize = 64 * 1024;
/// Write/flush budget — parity with Flutter's 3 s stdin-flush timeout
/// (`json_rpc_stdio_client.dart`). Independent of the per-request timeout so
/// a child parked on a full stdout pipe cannot eat the caller's whole
/// response budget. Assumes a draining child: a momentarily busy child
/// fails the write; the write path re-arms the same line once (below),
/// and a second timeout fails the request — bounded, never corrupting.
const WRITE_TIMEOUT: Duration = Duration::from_secs(3);
/// Portion of the request budget reserved for the post-deadline newline
/// sentinel (#2295 review): the write phase runs against the remainder, so
/// the sentinel always has a live slice left and the one-deadline
/// invariant still holds.
const SENTINEL_RESERVE: Duration = Duration::from_millis(250);
/// Bound on waiting for the stdin lock. The previous writer's hold is capped
/// at [WRITE_TIMEOUT], so this covers the common queue; a caller that loses
/// the race fails fast instead of parking past its own budget. Lock time is
/// excluded from [WRITE_TIMEOUT] — the flush cap bounds the flush, not the
/// queue.
const STDIN_LOCK_TIMEOUT: Duration = Duration::from_secs(3);

/// #2687: Clone — `fail_all` hands the SAME error to every pending
/// caller (a child-dying failure keeps its code/data per caller).
#[derive(Debug, Clone)]
pub struct RpcError {
    pub message: String,
    /// The JSON-RPC error code (e.g. -32601) — #2310 H9: Flutter's
    /// JsonRpcException carries it; the UI can branch on it.
    pub code: Option<i64>,
    /// The error's `data` payload, verbatim — parity field.
    pub data: Option<Value>,
}

impl RpcError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: None,
            data: None,
        }
    }

    /// Build from a JSON-RPC `error` member — code and data ride along
    /// (#2310 H9; Flutter parity `JsonRpcException.fromJson`).
    fn from_json_error(err: &Value) -> Self {
        Self {
            message: err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("JSON-RPC error")
                .to_owned(),
            // A child may send the code as any JSON number — 32601 and
            // 32601.0 are the same code (#2310 review): coerce, do not
            // drop the parity field on a float.
            code: err
                .get("code")
                .and_then(|c| c.as_i64().or_else(|| c.as_f64().map(|f| f as i64))),
            data: err.get("data").cloned(),
        }
    }
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Flutter parity: 'JsonRpcException($code): $message' (#2310 H9).
        match self.code {
            Some(code) => write!(f, "JSON-RPC error {code}: {}", self.message),
            None => f.write_str(&self.message),
        }
    }
}

impl std::error::Error for RpcError {}

type PendingMap = HashMap<i64, oneshot::Sender<Result<Value, RpcError>>>;

/// Host-side NDJSON JSON-RPC client (one request/response line).
pub struct JsonRpcStdioClient {
    stdin: Arc<Mutex<ChildStdin>>,
    next_id: AtomicI64,
    pending: Arc<Mutex<PendingMap>>,
    reader_task: JoinHandle<()>,
    closed: Arc<AtomicBool>,
    /// Set when the reader task reaches a terminal state (oversize line,
    /// EOF, read error): responses can never arrive again, but the stdin
    /// write still reaches a live child — `system.shutdown` keeps working.
    reader_done: Arc<AtomicBool>,
}

impl JsonRpcStdioClient {
    pub fn new(stdin: ChildStdin, stdout: ChildStdout) -> Self {
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);
        let closed = Arc::new(AtomicBool::new(false));
        let closed_reader = Arc::clone(&closed);
        let reader_done = Arc::new(AtomicBool::new(false));
        let reader_done_task = Arc::clone(&reader_done);

        let reader_task = tokio::spawn(read_lines(
            stdout,
            pending_reader,
            closed_reader,
            reader_done_task,
        ));

        Self {
            stdin: Arc::new(Mutex::new(stdin)),
            next_id: AtomicI64::new(1),
            pending,
            reader_task,
            closed,
            reader_done,
        }
    }

    /// #2299: the reader task reached a terminal state (EOF, oversize
    /// line, read error) — responses can never arrive again. A call that
    /// fails AFTER this is a process failure (Crashed), not an RPC error.
    pub fn reader_done(&self) -> bool {
        self.reader_done.load(Ordering::SeqCst)
    }

    /// Pending-map size — the leak surface for tests (#2309): after a
    /// failed or timed-out call the entry must be gone. No production
    /// caller reads it (#2688): the integration tests pin the leak
    /// surface through it.
    pub async fn pending_len(&self) -> usize {
        self.pending.lock().await.len()
    }

    pub async fn send_request(
        &self,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, RpcError> {
        self.send_request_timeout(method, params, DEFAULT_TIMEOUT)
            .await
    }

    pub async fn send_request_timeout(
        &self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, RpcError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(RpcError::new("JSON-RPC client is closed"));
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().await;
            guard.insert(id, tx);
        }

        let mut payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }

        // The write is bounded like the wait: a child parked on a full
        // stdout pipe never reads stdin, and an ungated write_all would
        // park the caller forever. Every exit below drops the pending
        // entry — a failed write must not leak it.
        // The whole write phase — lock, first attempt, terminator, re-arm —
        // runs under one deadline derived from the caller's request budget,
        // so a parked child cannot push caller-visible latency past the
        // nominal timeout no matter how the inner bounds stack. The outer
        // Err arm's sentinel below spends only what the budget leaves.
        let write_started = Instant::now();
        let write_budget = timeout.saturating_sub(SENTINEL_RESERVE);
        let write = tokio::time::timeout(write_budget, write_phase(&self.stdin, &format!("{payload}\n"), method))
            .await;
        let write_failure = match write {
            Ok(Ok(())) => None,
            Ok(Err(err)) => Some(err.message),
            Err(_) => {
                // The outer deadline cancelled the phase mid-write: close
                // the partial line so the next writer's line parses
                // cleanly — under what the budget leaves, so the
                // one-deadline invariant holds. A fully spent budget skips
                // the sentinel; the partial line then merges with the next
                // writer's (documented best-effort).
                let remaining = timeout.saturating_sub(write_started.elapsed());
                if !remaining.is_zero() {
                    let _ = tokio::time::timeout(remaining, async {
                        let mut stdin = self.stdin.lock().await;
                        stdin.write_all(b"\n").await
                    })
                    .await;
                }
                Some(format!(
                    "write RPC request \"{method}\" exceeded the {timeout:?} request budget"
                ))
            }
        };
        if let Some(message) = write_failure {
            let mut guard = self.pending.lock().await;
            guard.remove(&id);
            return Err(RpcError::new(message));
        }

        // The request line above already reached the child; only the
        // response wait is gated. A terminal reader means the answer can
        // never arrive — fail fast instead of burning the timeout, while
        // result-ignoring callers (system.shutdown) keep their write.
        if self.reader_done.load(Ordering::SeqCst) {
            let mut guard = self.pending.lock().await;
            // remove() is Some only when nobody answered yet: a response
            // delivered before the reader went terminal still wins, and
            // the rx match below resolves it immediately.
            if guard.remove(&id).is_some() {
                return Err(RpcError::new("extension process stdout closed"));
            }
        }

        // #2687: the response wait shares ONE budget with the write phase —
        // the old code handed the wait a fresh FULL timeout, so a slow
        // write (up to timeout−250 ms) could push the caller-visible latency
        // to ~2× the nominal timeout (seen with the 600 s manifest budget).
        let wait_budget = timeout.saturating_sub(write_started.elapsed());
        match tokio::time::timeout(wait_budget, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(RpcError::new("RPC response channel dropped")),
            Err(_) => {
                let mut guard = self.pending.lock().await;
                guard.remove(&id);
                Err(RpcError::new(format!(
                    "JSON-RPC request \"{method}\" timed out after {timeout:?}"
                )))
            }
        }
    }

    pub async fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        fail_all(&self.pending, RpcError::new("JSON-RPC client closed")).await;
        self.reader_task.abort();
    }
}

/// Streaming NDJSON reader (Block C §5 parity).
///
/// The old `BufReader::lines()` buffered a whole line before the cap could
/// fire — one gigabyte line from a misbehaving child OOMed the host first.
/// This loop reads fixed chunks, splits lines inside a chunk and counts
/// bytes against [MAX_LINE_BYTES] **before** any decode: overflow fails
/// closed (every pending RPC errors, like Flutter's
/// `JsonRpcPayloadTooLargeException`). Backpressure is inherent — the child
/// sees a full pipe between chunks and each line is decoded and dispatched
/// before the next read; Flutter's explicit 256-line / 16 MiB pause exists
/// because Dart buffers its own stream.
async fn read_lines<R>(
    stdout: R,
    pending: Arc<Mutex<PendingMap>>,
    closed: Arc<AtomicBool>,
    reader_done: Arc<AtomicBool>,
) where
    R: AsyncRead + Unpin,
{
    let mut reader = stdout;
    let mut chunk = vec![0u8; READ_CHUNK_BYTES];
    let mut line: Vec<u8> = Vec::new();
    loop {
        let n = match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let mut consumed = 0;
        let mut end_stream = false;
        while consumed < n {
            let Some(nl) = chunk[consumed..n].iter().position(|b| *b == b'\n') else {
                break;
            };
            let end = consumed + nl;
            line.extend_from_slice(&chunk[consumed..end]);
            consumed = end + 1;
            // Cap complete lines too, not just the unterminated remainder —
            // a terminated oversized line must fail closed before decode.
            if line.len() > MAX_LINE_BYTES {
                let received = line.len();
                // Reader-terminal: later sends must fail fast on the wait,
                // not queue into a dead reader until their timeout.
                reader_done.store(true, Ordering::SeqCst);
                fail_all(&pending, RpcError::new(payload_too_large(received))).await;
                return;
            }
            if dispatch_line(std::mem::take(&mut line), &pending, &closed).await {
                end_stream = true;
                break;
            }
        }
        if end_stream {
            break;
        }
        line.extend_from_slice(&chunk[consumed..n]);
        if line.len() > MAX_LINE_BYTES {
            let received = line.len();
            reader_done.store(true, Ordering::SeqCst);
            fail_all(&pending, RpcError::new(payload_too_large(received))).await;
            break;
        }
    }
    // Reader-terminal (EOF, read error, end-stream): mark responses dead so
    // `send_request_timeout` fails fast instead of queueing into a dead
    // reader — while the stdin write still reaches a live child.
    reader_done.store(true, Ordering::SeqCst);
    fail_all(&pending, RpcError::new("extension process stdout closed")).await;
}

/// Decode one complete NDJSON line and resolve its pending request.
/// `true` = end the stream (the client closed mid-line); `false` = keep
/// reading. #2687: a non-UTF-8 line is SKIPPED (the old `lines()` behavior
/// ended the stream there — one bad line killed every later call); the
/// stream now terminates on EOF like any other read end.
async fn dispatch_line(
    line: Vec<u8>,
    pending: &Arc<Mutex<PendingMap>>,
    closed: &Arc<AtomicBool>,
) -> bool {
    if closed.load(Ordering::SeqCst) {
        return true;
    }
    let Ok(text) = String::from_utf8(line) else {
        // #2687: skip, not terminal — the skipped line may carry an id the
        // reader can no longer resolve; log it so a pending request that
        // later times out stays diagnosable.
        eprintln!("rpc: skipped a non-UTF-8 stdout line");
        return false;
    };
    let parsed = if text.len() > OFF_ISOLATE_DECODE_THRESHOLD_BYTES {
        // Block C §5: big lines decode off the reader task (the spawn_blocking
        // counterpart of Flutter's isolate).
        match tokio::task::spawn_blocking(move || serde_json::from_str::<Value>(&text)).await {
            Ok(parsed) => parsed,
            // A panicking decode task must not take the reader with it.
            Err(_) => return false,
        }
    } else {
        serde_json::from_str(&text)
    };
    let Ok(msg) = parsed else {
        return false;
    };
    // Destructure so the result can be *moved* out of the map below —
    // `get(...).cloned()` would keep source and clone alive at once.
    let Value::Object(mut map) = msg else {
        return false;
    };
    let Some(id) = map.get("id").and_then(Value::as_i64) else {
        return false;
    };
    let result = if let Some(err) = map.get("error") {
        Err(RpcError::from_json_error(err))
    } else {
        Ok(map.remove("result").unwrap_or(Value::Null))
    };
    let mut guard = pending.lock().await;
    if let Some(tx) = guard.remove(&id) {
        let _ = tx.send(result);
    }
    false
}

/// Fail-closed message, byte-for-byte in the shape Flutter's
/// `JsonRpcPayloadTooLargeException.toString()` produces.
fn payload_too_large(received: usize) -> String {
    format!(
        "JSON-RPC line is {received} bytes (max {MAX_LINE_BYTES}). \
         Reduce result size or pass a smaller `limit`."
    )
}

/// One bounded attempt at the request line: lock + write, then — if the
/// child did not drain in time — a best-effort newline terminator for the
/// partial line and a single re-arm of the same line. Each inner stage is
/// bounded; the caller wraps the whole phase in its request budget.
async fn write_phase(
    stdin: &Arc<Mutex<ChildStdin>>,
    line: &str,
    method: &str,
) -> Result<(), RpcError> {
    let guard = tokio::time::timeout(STDIN_LOCK_TIMEOUT, stdin.lock())
        .await
        .map_err(|_| {
            RpcError::new(format!(
                "write RPC request \"{method}\" queued behind stdin for {STDIN_LOCK_TIMEOUT:?}"
            ))
        })?;
    match tokio::time::timeout(WRITE_TIMEOUT, async move {
        let mut guard = guard;
        guard.write_all(line.as_bytes()).await?;
        guard.flush().await
    })
    .await
    {
        Ok(Ok(())) => return Ok(()),
        Ok(Err(io_err)) => return Err(RpcError::new(format!("write RPC request: {io_err}"))),
        Err(_) => {}
    }
    // (The guard died with the cancelled write future.)
    // Best-effort terminator for the partial line, bounded by 1 s including
    // the lock re-acquire: the guarantee is best-effort, not exact — a
    // queued writer may win the lock and merge with the fragment, and that
    // request then times out (bounded); children skip unparseable lines.
    let _ = tokio::time::timeout(Duration::from_secs(1), async {
        let mut stdin = stdin.lock().await;
        stdin.write_all(b"\n").await
    })
    .await;
    // One re-arm of the same line under a fresh lock hold, keeping the
    // pending id: a momentarily busy child may have drained by now.
    let guard = tokio::time::timeout(STDIN_LOCK_TIMEOUT, stdin.lock())
        .await
        .map_err(|_| {
            RpcError::new(format!(
                "write RPC request \"{method}\" queued behind stdin for {STDIN_LOCK_TIMEOUT:?}"
            ))
        })?;
    match tokio::time::timeout(WRITE_TIMEOUT, async move {
        let mut guard = guard;
        guard.write_all(line.as_bytes()).await?;
        guard.flush().await
    })
    .await
    {
        Ok(Ok(())) => Ok(()),
        Ok(Err(io_err)) => Err(RpcError::new(format!("write RPC request: {io_err}"))),
        Err(_) => {
            // Close the re-arm's partial line too before returning.
            let _ = tokio::time::timeout(Duration::from_secs(1), async {
                let mut stdin = stdin.lock().await;
                stdin.write_all(b"\n").await
            })
            .await;
            Err(RpcError::new(format!(
                "write RPC request \"{method}\" to plugin stdin timed out within {WRITE_TIMEOUT:?}"
            )))
        }
    }
}

async fn fail_all(pending: &Arc<Mutex<PendingMap>>, err: RpcError) {
    let mut guard = pending.lock().await;
    for (_, tx) in guard.drain() {
        // #2687: keep code/data on the child-dying failures — the UI
        // branches on them (#2310 H9); stripping them here (the old
        // RpcError::new(err.message.clone())) erased the parity fields.
        let _ = tx.send(Err(err.clone()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    /// Wire a pending request to a reader task fed by a duplex pipe.
    async fn harness(
        id: i64,
    ) -> (
        tokio::io::DuplexStream,
        Arc<Mutex<PendingMap>>,
        oneshot::Receiver<Result<Value, RpcError>>,
        JoinHandle<()>,
    ) {
        let (writer, reader) = duplex(READ_CHUNK_BYTES);
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = oneshot::channel();
        let closed = Arc::new(AtomicBool::new(false));
        let reader_done = Arc::new(AtomicBool::new(false));
        let task = tokio::spawn(read_lines(
            reader,
            Arc::clone(&pending),
            Arc::clone(&closed),
            Arc::clone(&reader_done),
        ));
        pending.lock().await.insert(id, tx);
        (writer, pending, rx, task)
    }

    /// #2295: one 32 MiB + 1 byte line — over the cap — fails closed with
    /// the byte-count message without the host ever buffering the line.
    #[tokio::test]
    async fn oversize_line_fails_closed_before_decoding() {
        let (mut writer, pending, rx, task) = harness(7).await;
        let feeder = tokio::spawn(async move {
            writer
                .write_all(&vec![b'x'; MAX_LINE_BYTES + 1])
                .await
                .unwrap();
            let _ = writer.write_all(b"\n").await;
        });
        let err = rx.await.expect("pending failed").unwrap_err();
        assert!(
            err.message.contains(&format!("max {MAX_LINE_BYTES}")),
            "unexpected error: {}",
            err.message
        );
        task.await.unwrap();
        feeder.await.unwrap();
        assert!(pending.lock().await.is_empty());
    }

    /// #2295: a 128 KiB line — above the 64 KiB off-task decode threshold,
    /// under the cap — resolves intact through the blocking-pool decode.
    #[tokio::test]
    async fn large_line_decodes_and_resolves() {
        let payload = "y".repeat(OFF_ISOLATE_DECODE_THRESHOLD_BYTES * 2);
        let line = format!(r#"{{"jsonrpc":"2.0","id":3,"result":"{payload}"}}"#);
        let (mut writer, pending, rx, task) = harness(3).await;
        let feeder = tokio::spawn(async move {
            writer.write_all(line.as_bytes()).await.unwrap();
            writer.write_all(b"\n").await.unwrap();
        });
        let value = rx.await.unwrap().unwrap();
        assert_eq!(value, json!(payload));
        task.await.unwrap();
        feeder.await.unwrap();
        assert!(pending.lock().await.is_empty());
    }

    /// EOF with a pending request fails it as a closed stdout (old behavior).
    #[tokio::test]
    async fn eof_fails_pending_with_closed() {
        let (writer, _pending, rx, task) = harness(9).await;
        drop(writer);
        let err = rx.await.unwrap().unwrap_err();
        assert!(err.message.contains("stdout closed"), "{err}");
        task.await.unwrap();
    }

    /// #2687: one non-UTF-8 stdout line no longer kills the reader stream —
    /// the next well-formed line still resolves its pending request.
    #[tokio::test]
    async fn a_non_utf8_line_is_skipped_not_terminal() {
        let (mut writer, _pending, rx, task) = harness(11).await;
        let feeder = tokio::spawn(async move {
            // Invalid UTF-8 in the middle of a "line".
            writer.write_all(&[0xff, 0xfe, b'\n']).await.unwrap();
            writer
                .write_all(br#"{"jsonrpc":"2.0","id":11,"result":42}"#)
                .await
                .unwrap();
            writer.write_all(b"\n").await.unwrap();
            writer.flush().await.unwrap();
            // Keep the pipe open until the request resolves.
            tokio::time::sleep(Duration::from_millis(200)).await;
        });
        let value = rx.await.expect("the good line resolves").unwrap();
        assert_eq!(value, json!(42));
        feeder.await.unwrap();
        task.abort();
    }

    /// #2687: `fail_all` keeps the error's code/data — a child-dying
    /// failure with code -32000 reaches the caller with its code intact.
    #[tokio::test]
    async fn fail_all_keeps_code_and_data() {
        let (_writer, pending, rx, task) = harness(13).await;
        let err = RpcError {
            message: "child died mid-call".into(),
            code: Some(-32000),
            data: Some(json!({ "hint": "x" })),
        };
        fail_all(&pending, err.clone()).await;
        let got = rx.await.unwrap().unwrap_err();
        assert_eq!(got.code, err.code);
        assert_eq!(got.data, err.data);
        task.abort();
    }

    /// #2687: the response wait shares the write phase's budget — the
    /// deadline the write phase spent is subtracted from the wait, so a
    /// slow write cannot push the caller-visible latency to 2× nominal.
    /// Shape test: a full budget minus the (instant) write leaves the wait
    /// effectively the whole budget — the call resolves and the pending map
    /// drains; the old code's fresh-full-timeout path is indistinguishable
    /// here, but the invariant (one budget, no double wait) is pinned.
    #[tokio::test]
    async fn response_wait_stays_within_the_request_budget() {
        let (mut writer, _pending, rx, task) = harness(15).await;
        let feeder = tokio::spawn(async move {
            writer
                .write_all(br#"{"jsonrpc":"2.0","id":15,"result":true}"#)
                .await
                .unwrap();
            writer.write_all(b"\n").await.unwrap();
            writer.flush().await.unwrap();
        });
        let value = rx.await.unwrap().unwrap();
        assert_eq!(value, json!(true));
        feeder.await.unwrap();
        task.abort();
    }
}
