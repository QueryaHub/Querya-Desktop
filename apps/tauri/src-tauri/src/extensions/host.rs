//! Extension process host: spawn + handshake/ping/shutdown over NDJSON JSON-RPC.
//!
//! #2299 lifecycle: a per-session WATCHDOG task is the only reaper — it
//! polls `try_wait`, auto-restarts a crashed child (bounded), and reports
//! the ExitStatus to `stop()` through a buffered channel, so a crash that
//! preceded stop() still reports Exited/Crashed instead of a fabricated
//! Killed. Children spawn in their own process group (setsid + PDEATHSIG on
//! unix) so stop() kills the grandchildren through the group. #2380: the
//! Windows half is a Job Object with KILL_ON_JOB_CLOSE — the whole tree
//! dies together, at the sweep and at app quit (`extensions::job`).

#[cfg(windows)]
use super::job::{resume_after_assign, ChildJob};
use super::manifest::ExtensionManifest;
use super::rpc::{JsonRpcStdioClient, RpcError};
use super::sandbox::{self, SandboxSpec};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
#[cfg(test)]
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Mutex, Notify};
#[cfg(windows)]
use windows::Win32::System::Threading::CREATE_SUSPENDED;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// #2581 security review: bound of the consent park INSIDE `start`. The
/// mount path settles the gate before `start` runs, so the park is
/// normally instant; the bound is the safety net for a gate nobody will
/// ever settle (a manifest that drifts between the command layer's
/// `request_consent` parse and `start`'s own, or a future driver
/// manifest declaring `network: none` with no dialog on its path) — on
/// expiry the launch proceeds with the denied noted fallback.
const CONSENT_PARK_TIMEOUT: Duration = Duration::from_secs(60);
/// The JSON-RPC protocol this host speaks (#2300): a child declaring
/// another version is a startup error, not a silent mismatch.
const SUPPORTED_PROTOCOL_VERSION: i64 = 1;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
/// Bound of the stderr diagnostic tail (#2023) — diagnostics, not a log sink.
const STDERR_TAIL_LINES: usize = 200;
/// A single overlong stderr line is cut here (char-boundary safe) so one
/// chatty write cannot inflate the ring buffer's memory.
const STDERR_MAX_LINE: usize = 4096;
/// #2299: the watchdog's poll interval — cheap (try_wait is a waitpid poll)
/// and quick enough that a crash is noticed between user interactions.
const WATCHDOG_TICK: Duration = Duration::from_millis(250);
/// #2299: consecutive crash-restarts a session gets before it stays dead
/// (a crash-looping extension must not hot-loop the registry forever).
const MAX_RESTARTS: usize = 3;
/// #2299: after the group kill, the watchdog's status report is this close.
const KILL_REPORT_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionSessionInfo {
    pub session_id: String,
    pub extension_id: String,
    pub protocol_version: Value,
    pub executable: String,
}

/// The ceiling a manifest's `timeout_seconds` may set for a session's
/// calls — generous on purpose (the clickhouse driver declares 600), but
/// a manifest must not be able to hang a dead child's call indefinitely
/// (#2376 review).
const MAX_CALL_TIMEOUT_SECS: i64 = 3600;

/// How an extension session's child process ended during `stop` (#2134):
/// a distinguishable state — «did not answer in time and was killed» must
/// not read the same as «exited by itself». #2299: the ExitStatus is READ
/// — a crash (non-zero exit or signal) reports `Crashed`, a clean exit
/// reports `Exited`, and stop()'s own kill (a group kill, so the
/// grandchildren die too) reports `Killed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum ExtensionStopOutcome {
    /// The child exited by itself within the shutdown budget.
    Exited { code: Option<i32> },
    /// The child died on its own terms — a crash, not a clean exit
    /// (#2299): non-zero exit code or a signal.
    Crashed {
        code: Option<i32>,
        signal: Option<i32>,
    },
    /// The child did not exit in time and was killed (as a GROUP —
    /// #2299: the grandchildren die with it).
    Killed,
}

/// Typed extension-host boundary failures — the UI can branch on `kind`
/// (#2126; ConnectionError pattern). `Handshake` carries the timeout the
/// echo extension simulates (`--ignore-shutdown`-style probes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
// camelCase: the enum-level rename_all covers struct-variant FIELDS too,
// and `sessionId` must stay camelCase for the UI (McpStatus precedent).
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExtHostError {
    /// A session with this id is already registered.
    AlreadyRunning { session_id: String },
    /// No session with this id exists (call / ping / stop).
    UnknownSession { session_id: String },
    /// The executable is outside the catalog (#2024 policy).
    NotInCatalog { executable: String },
    /// The child process could not be spawned.
    Spawn { message: String },
    /// `system.handshake` failed, timed out, or answered without an id.
    Handshake { message: String },
    /// A stdio pipe was unavailable at spawn time — or a wire param bag
    /// was malformed where the wire expected one (#2536: the driver
    /// session's connect params).
    Protocol { message: String },
    /// A JSON-RPC call round-tripped an error. `code` is the JSON-RPC
    /// error code (-32601 for "method not found", application codes for
    /// the extension's own errors) — #2310 H9 lets the UI branch on it.
    Rpc {
        message: String,
        code: Option<i64>,
        data: Option<Value>,
    },
    /// The child is gone — a crash, not a "method not found" (#2299): the
    /// question could never be answered by this process.
    Crashed { message: String },
    /// The manifest beside the executable failed to parse or validate
    /// (#2300).
    Manifest { message: String },
    /// The extensions CATALOG itself failed to resolve — a broken
    /// `QUERYA_HELLO_PANEL_BIN` used to empty the catalog and every
    /// spawn answered the opaque NotInCatalog (#2310 M12).
    Catalog { message: String },
}

impl std::fmt::Display for ExtHostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AlreadyRunning { session_id } => {
                write!(f, "extension session already running: {session_id}")
            }
            Self::UnknownSession { session_id } => {
                write!(f, "unknown extension session: {session_id}")
            }
            Self::NotInCatalog { executable } => {
                write!(
                    f,
                    "extension executable is not in the catalog: {executable}"
                )
            }
            Self::Spawn { message }
            | Self::Handshake { message }
            | Self::Protocol { message }
            | Self::Crashed { message }
            | Self::Manifest { message }
            | Self::Catalog { message } => f.write_str(message),
            Self::Rpc { message, .. } => f.write_str(message),
        }
    }
}

impl std::error::Error for ExtHostError {}

struct LiveSession {
    info: ExtensionSessionInfo,
    /// The manifest-declared call timeout (#2376) — the session's own
    /// `sandbox.permissions.resources.timeout_seconds`, or the host
    /// default. The watchdog's auto-restart swaps the rpc client, not
    /// this: a restarted child keeps its manifest's promise.
    call_timeout: Duration,
    /// #2299: the watchdog SWAPS this on auto-restart — call()/ping()
    /// clone it under the registry lock, so every call rides the live
    /// child's client.
    rpc: Arc<JsonRpcStdioClient>,
    /// Bounded tail of the child's stderr, fed by the drain task (#2023).
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    /// #2380: the direct-launch honesty note (a declared `network: none`
    /// is not enforced there) — a DEDICATED field, not ring content: the
    /// ring is bounded and a chatty extension evicts it, the note must
    /// not. `stderr_tail()` prepends it.
    sandbox_note: Option<String>,
    /// The drain task's handle: a grandchild process can inherit the stderr
    /// fd and keep the read alive after the child exits, so `stop` aborts
    /// it instead of waiting for EOF that may never come (#2023 review).
    drain: tokio::task::JoinHandle<()>,
    /// #2299: the child died — calls fail as `Crashed`, list() hides the
    /// session until stop() collects its outcome.
    dead: Arc<AtomicBool>,
    /// #2299: stop() owns the outcome now — the watchdog stops restarting.
    stopping: Arc<AtomicBool>,
    /// Current child pid (updated on every auto-restart) — the unix group
    /// sweep targets it. Windows keeps it for `child_pid()` diagnostics;
    /// its sweep rides the Job Object (#2380).
    pid: Arc<AtomicUsize>,
    /// The session's killable process group (#2299 unix / #2380 windows):
    /// the sweep + the app-quit kill hang off it.
    group: ProcessGroup,
    /// #2299: the watchdog is the ONLY reaper — it reports the ExitStatus
    /// here (buffered: a crash that preceded stop() still reports
    /// Exited/Crashed, never a fabricated Killed). `None` = the status is
    /// UNKNOWN (a wedged waitpid) — reported as a crash, not a clean exit.
    status_rx: mpsc::Receiver<Option<ExitStatus>>,
    /// #2299 review: this session's start generation (see ExtensionHost).
    generation: u64,
    /// #2536: how many times the watchdog has respawned the child under
    /// this session_id. The driver session watches this counter — a bump
    /// means the live child never received `injectCredentials`/`db.connect`
    /// (the respawn swapped the rpc in place; #2299), so its answers to
    /// the old connectionId are plain Rpc errors the dead-window eviction
    /// never sees. Bumped under the registry lock, at the rpc swap.
    respawns: AtomicU64,
    /// Per-session sandbox scratch (#2300) — removed on stop().
    scratch: PathBuf,
}

/// In-process registry of running extension sessions. The Arc is shared
/// with the watchdog (#2299): auto-restart swaps the registry entry's rpc
/// in place. Clone = a cheap handle to the SAME registry/generation/
/// consent (every field is an Arc).
#[derive(Default)]
pub struct ExtensionHost {
    sessions: Arc<Mutex<HashMap<String, LiveSession>>>,
    /// #2299 review (TOCTOU): one generation per `start` — the watchdog
    /// swaps a respawn into the registry ONLY while the entry is still
    /// its own generation, so a stale watchdog from a replaced session
    /// cannot bleed its rpc/drain into the new one.
    generation: Arc<AtomicU64>,
    /// #2563: the sandbox consent gate — one shared gate for every
    /// direct launch (a consent covers the launch SHAPE, not one child).
    /// `None` = no gate configured: every launch proceeds (the pre-#2563
    /// behaviour, and the driver path, which has no dialog yet).
    consent: Option<Arc<SandboxConsent>>,
    /// #2687: serializes the dead-check→insert of `start` — two concurrent
    /// starts of the same id both passed the dead-check and double-spawned
    /// (the loser's collect killed the winner's live child). One start at a
    /// time; the second re-checks under the lock and returns AlreadyRunning.
    start_lock: Arc<tokio::sync::Mutex<()>>,
}

impl Clone for ExtensionHost {
    /// Clone = the SAME registry/generation/consent/start-lock (every field
    /// is an Arc or shared handle) — a cheap handle for a concurrent `start`
    /// (#2563 tests drive start from a spawned task; #2687: the clone MUST
    /// share the start lock, or the serialization it adds is per-handle).
    fn clone(&self) -> Self {
        Self {
            sessions: Arc::clone(&self.sessions),
            generation: Arc::clone(&self.generation),
            consent: self.consent.as_ref().map(Arc::clone),
            start_lock: Arc::clone(&self.start_lock),
        }
    }
}

/// The unenforced-network-policy consent gate (#2563) — the Flutter
/// `UnsandboxedLaunchConsentGate` parity: the direct path (Windows,
/// Linux probe-failure) does not enforce a declared `network: none`, so
/// a launch that declares none must be confirmed by the user ONCE
/// before the host spawns it. `pending` = a dialog request is live;
/// `approved` = the user confirmed (a consent covers the launch shape,
/// not one child); `denied` = the launch fell back to the R1-R3 text
/// note (the sandbox_note path) — never re-asks within the process.
#[derive(Default)]
pub struct SandboxConsent {
    state: StdMutex<ConsentState>,
    /// Notified on every state landing (approve/deny/fresh request), so
    /// a start() parked on `wait` wakes without polling.
    changed: Notify,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum ConsentState {
    /// Nothing asked yet — `start` parks here and requests the dialog.
    #[default]
    Fresh,
    /// A dialog request is pending (or was requested and is unanswered).
    Pending,
    /// The user confirmed the unenforced launch.
    Approved,
    /// The user declined — the launch proceeds with the R1-R3 text
    /// fallback (sandbox_note), and no further dialog is requested.
    Denied,
}

impl SandboxConsent {
    /// The current state.
    pub fn state(&self) -> ConsentState {
        self.state
            .lock()
            .map(|s| *s)
            .unwrap_or(ConsentState::Fresh)
    }

    /// #2563: park until the user SETTLES the dialog (Approved/Denied) —
    /// `Pending` alone does not release the park: it only means a dialog
    /// request is live (possibly this caller's own `request_dialog`,
    /// which used to self-release the wait — #2581's first-launch bug).
    /// The caller (the command layer, or `start`'s gate) settles it with
    /// `settle`. Returns the settled state. The notify is enabled BEFORE
    /// the re-check so a settle landing between the check and the enable
    /// is never missed.
    pub async fn wait(&self) -> ConsentState {
        loop {
            // The notify future REGISTERS on `enable()` — before the
            // state check — so a settle landing between the check and
            // the await can never be missed (the security review's
            // missed-wakeup race). The registration is single-use; the
            // loop re-creates it on every wake.
            let notified = self.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let settled = {
                let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                match *guard {
                    ConsentState::Approved | ConsentState::Denied => Some(*guard),
                    ConsentState::Fresh | ConsentState::Pending => None,
                }
            };
            if let Some(state) = settled {
                return state;
            }
            notified.await;
        }
    }

    /// Request the consent dialog for a fresh unenforced launch: parks
    /// the state at `Pending` (waking `wait`) and returns whether a
    /// dialog must actually be shown — `false` when the state already
    /// moved (another start raced, or the user already settled it).
    pub fn request_dialog(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if *guard != ConsentState::Fresh {
            return false;
        }
        *guard = ConsentState::Pending;
        drop(guard);
        self.changed.notify_waiters();
        true
    }

    /// Settle the pending dialog: `approve` confirms the unenforced
    /// launch; `deny` keeps the R1-R3 text note as the only honesty
    /// signal. Both wake the parked starts.
    pub fn settle(&self, approved: bool) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *guard = if approved {
            ConsentState::Approved
        } else {
            ConsentState::Denied
        };
        drop(guard);
        self.changed.notify_waiters();
    }
}

/// Spawn an extension child: its own process group (setsid — stop() kills
/// the GROUP so grandchildren die too, #2299) and PDEATHSIG so a dead
/// parent never orphans it (unix). #2380: the Windows half is a Job
/// Object — the child spawns SUSPENDED, joins the session's job (the
/// group), then resumes: a suspended child cannot orphan a grandchild
/// before the assignment.
fn spawn_extension(
    executable: &Path,
    args: &[String],
    spec: &SandboxSpec,
    group: &ProcessGroup,
) -> std::io::Result<Child> {
    // #2300: bwrap / sandbox-exec wrap the plugin; the fallback (Windows,
    // probe failure) launches the binary directly.
    let (outer, argv) = sandbox::build_launch(executable, args, spec);
    let mut cmd = Command::new(&outer);
    cmd.args(&argv)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        // Never inherit the parent's secrets — the sanitized map is the
        // whole environment (#2300; Flutter: includeParentEnvironment=false).
        .env_clear()
        .envs(sandbox::sanitized_env(spec))
        .current_dir(&spec.scratch);
    // #2380: the suspended spawn is the Windows half of the group story —
    // the job assignment below lands before the child can spawn anything.
    #[cfg(windows)]
    cmd.creation_flags(CREATE_SUSPENDED.0);
    // unix: the setsid below IS the group; the sweep targets its pid.
    #[cfg(unix)]
    let _ = group;
    #[cfg(unix)]
    unsafe {
        // #2537: the manifest's resource policy, ENFORCED — RLIMIT_NOFILE
        // carries the declared fd budget (the parity default when the
        // manifest declares none), RLIMIT_AS the declared memory ceiling.
        // rlimits survive the fork, so under bwrap/sandbox-exec they bound
        // the WRAPPED child too; on the direct path they bound the child
        // itself. (Windows has no pre_exec — the env hint is its floor.)
        let nofile = sandbox::fd_budget(spec);
        let memory_bytes = spec.memory_mb.map(|mb| mb.saturating_mul(1024 * 1024));
        cmd.pre_exec(move || {
            // Own group: kill(-pgid) reaches the grandchildren.
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            // Parent death signal — a BACKSTOP, not a guarantee: PDEATHSIG
            // fires on the death of the CREATING THREAD (tokio workers
            // live as long as the runtime, so in practice "until the host
            // dies"), and the fork→prctl window is inherent to pre_exec.
            // Under bwrap, --die-with-parent is the real mechanism.
            // prctl + PR_SET_PDEATHSIG are Linux-only — macOS's libc has
            // neither, and the setsid above is the whole story there.
            #[cfg(target_os = "linux")]
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            let nofile_lim = libc::rlimit {
                rlim_cur: nofile as libc::rlim_t,
                rlim_max: nofile as libc::rlim_t,
            };
            if libc::setrlimit(libc::RLIMIT_NOFILE, &nofile_lim) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            if let Some(bytes) = memory_bytes {
                let as_lim = libc::rlimit {
                    rlim_cur: bytes as libc::rlim_t,
                    rlim_max: bytes as libc::rlim_t,
                };
                if libc::setrlimit(libc::RLIMIT_AS, &as_lim) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let child = cmd.spawn()?;
    #[cfg(windows)]
    resume_after_assign(&child, group.job())?;
    Ok(child)
}

/// #2299 (unix) / #2380 (windows): the session's sweepable process group.
///
/// unix — the child's pid: setsid gave it its own group, so kill(-pgid)
/// reaches the grandchildren. The Arc is the SAME one `child_pid()` and
/// the watchdog's restart bookkeeping use (the sweep reads the CURRENT
/// pid — a restart swaps the target).
///
/// windows — the session's Job Object: TerminateJobObject reaches child
/// and grandchildren, and closing the job's LAST handle
/// (KILL_ON_JOB_CLOSE) takes them down at app quit too. The job is
/// per-session: a crash-restart terminates the old members, then the
/// respawned child joins the SAME job.
#[derive(Clone)]
enum ProcessGroup {
    #[cfg(unix)]
    Pid(Arc<AtomicUsize>),
    #[cfg(windows)]
    Job(Arc<ChildJob>),
}

impl ProcessGroup {
    /// The group sweep at the reap / stop (#2299/#2380): unix kills the
    /// process group, Windows terminates the job.
    fn sweep(&self) {
        #[cfg(unix)]
        match self {
            Self::Pid(pid) => kill_group(pid.load(Ordering::SeqCst) as u32),
        }
        #[cfg(windows)]
        match self {
            Self::Job(job) => job.terminate(),
        }
    }

    /// #2687: the pid-recycle guard — `sweep()` on a pid the kernel already
    /// recycled kills a STRANGER's process group (the reap happens in the
    /// watchdog, but the collect path in `start` sweeps the OLD entry's
    /// group too, possibly long after that child was reaped). `getpgid`
    /// answers 0 for the CALLER's own group and -1 (ESRCH) once the pid is
    /// GONE — the guard closes that common case. Remainder (#2776): a pid
    /// RECYCLED by a live process answers with the stranger's pgid
    /// (nonzero, ≠ -1), and if that stranger is its own group leader the
    /// sweep kills the stranger's group — rare (recycle-between-reap-and-
    /// collect), accepted best-effort. Windows has no such race: the Job
    /// Object outlives its last member and `terminate` is idempotent.
    #[cfg(unix)]
    fn sweep_guarded(&self, pid: &Arc<AtomicUsize>) {
        let pid = pid.load(Ordering::SeqCst) as u32;
        if pid == 0 {
            return;
        }
        let recycled = unsafe { libc::getpgid(pid as libc::pid_t) };
        if recycled == 0 || recycled == -1 {
            return;
        }
        self.sweep();
    }
}

#[cfg(windows)]
impl ProcessGroup {
    fn job(&self) -> &ChildJob {
        match self {
            Self::Job(job) => job,
        }
    }
}

/// Group kill (#2299): the negative pid addresses the child's process
/// group, so a grandchild that inherited the pipes dies with it. The
/// Windows half is the Job Object (`extensions::job`); `ProcessGroup`
/// picks the mechanism per platform.
#[cfg(unix)]
fn kill_group(pid: u32) {
    if pid == 0 {
        // The unseeded sentinel: kill(0) would mean the CALLER's whole
        // process group — not the intent anywhere here.
        return;
    }
    unsafe {
        libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
    }
}

/// Take the three stdio pipes — a missing pipe is a protocol failure, and
/// the caller cleans the scratch (the child is dropped: kill_on_drop).
fn take_stdio(
    child: &mut Child,
) -> Result<
    (
        tokio::process::ChildStderr,
        tokio::process::ChildStdin,
        tokio::process::ChildStdout,
    ),
    ExtHostError,
> {
    let stderr = child.stderr.take().ok_or(ExtHostError::Protocol {
        message: "extension stderr unavailable".into(),
    })?;
    let stdin = child.stdin.take().ok_or(ExtHostError::Protocol {
        message: "extension stdin unavailable".into(),
    })?;
    let stdout = child.stdout.take().ok_or(ExtHostError::Protocol {
        message: "extension stdout unavailable".into(),
    })?;
    Ok((stderr, stdin, stdout))
}

/// Drain the stderr pipe into the bounded ring buffer (#2023): an unread
/// pipe fills (~64K) and a chatty extension blocks mid-write, stalling
/// every RPC behind its timeout. The task ends on child exit (EOF) or
/// kill — the `take` cap keeps one gigantic line from inflating memory.
/// #2771: the cap cuts at a CHAR boundary — a partial trailing character
/// carries into the next read, so the lossy conversion never prints
/// U+FFFD at the seam of two records of one overlong line.
fn spawn_stderr_drain(
    stderr: impl AsyncRead + Unpin + Send + 'static,
    tail: Arc<Mutex<VecDeque<String>>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut buf: Vec<u8> = Vec::with_capacity(STDERR_MAX_LINE + 1);
        // Bytes of a multi-byte character the cap cut mid-sequence; they
        // head the next read and continue that character's record.
        let mut carry: Vec<u8> = Vec::new();
        loop {
            buf.clear();
            buf.extend_from_slice(&carry);
            carry.clear();
            let cap = (STDERR_MAX_LINE - buf.len()) as u64;
            match (&mut reader).take(cap).read_until(b'\n', &mut buf).await {
                // take-exhaustion (cap == 0) is NOT EOF: a stretch of
                // bytes that can never form valid chars (e.g. 0xFF runs)
                // fills `carry` to the cap — flush it lossy as one record
                // and keep reading, or the drain would stall with the
                // child blocked on a full pipe.
                Ok(0) if cap == 0 => {
                    if !buf.is_empty() {
                        push_ring_line(&tail, &buf).await;
                    }
                }
                Ok(0) | Err(_) => {
                    // EOF/kill: flush any carried tail so a line that
                    // ended without '\n' is not silently dropped.
                    if !buf.is_empty() {
                        push_ring_line(&tail, &buf).await;
                    }
                    break;
                }
                Ok(_) => {
                    // No '\n' at the end means the cap (or EOF) bit
                    // mid-line: cut at the last char boundary and carry
                    // the partial character into the next record (#2771).
                    if !buf.ends_with(b"\n") {
                        let cut = match std::str::from_utf8(&buf) {
                            Ok(_) => buf.len(),
                            Err(e) => e.valid_up_to(),
                        };
                        carry.extend_from_slice(&buf[cut..]);
                        buf.truncate(cut);
                    }
                    if !buf.is_empty() {
                        push_ring_line(&tail, &buf).await;
                    }
                }
            }
        }
    })
}

/// One ring record: lossy-convert the bytes, trim the line ending,
/// evict the oldest (#2023 ring semantics, unchanged).
async fn push_ring_line(tail: &Arc<Mutex<VecDeque<String>>>, bytes: &[u8]) {
    let line = String::from_utf8_lossy(bytes)
        .trim_end_matches(['\n', '\r'])
        .to_owned();
    let mut ring = tail.lock().await;
    if ring.len() >= STDERR_TAIL_LINES {
        ring.pop_front();
    }
    ring.push_back(line);
}

/// Run `system.handshake` against a fresh client and parse its answer —
/// shared by `start` and the #2299 auto-restart path.
async fn handshake_extension(
    rpc: &JsonRpcStdioClient,
    params: &Value,
) -> Result<(String, Value), ExtHostError> {
    let handshake = rpc
        .send_request_timeout("system.handshake", Some(params.clone()), HANDSHAKE_TIMEOUT)
        .await
        .map_err(|e| ExtHostError::Handshake {
            message: format!("system.handshake failed: {e}"),
        })?;
    let extension_id = handshake
        .get("extensionId")
        .or_else(|| handshake.get("pluginId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        // The child need not echo its identity: the HOST spawned it FOR a
        // known manifest, and the handshake params carry the pluginId the
        // host sent. The clickhouse driver answers without one — flutter
        // parity keeps the RESULT, never the identity, in the bridge
        // (#2375); the manifest stays the identity source (M1).
        .or_else(|| {
            params
                .get("pluginId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .ok_or_else(|| ExtHostError::Handshake {
            message: "system.handshake response without extensionId".into(),
        })?;
    // Protocol honesty (#2300): the child must DECLARE a supported version.
    // #2687: a float 1.0 is the same protocol as 1 — rpc.rs:89-91 coerces
    // float codes at the same boundary; coerce here too (parity).
    let declared = handshake.get("protocolVersion").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_f64().map(|f| f as i64))
            .or_else(|| v.as_u64().map(|u| u as i64))
    });
    match declared {
        Some(SUPPORTED_PROTOCOL_VERSION) => {}
        other => {
            return Err(ExtHostError::Handshake {
                message: format!(
                    "extension speaks protocolVersion {other:?}; this host speaks {SUPPORTED_PROTOCOL_VERSION}"
                ),
            })
        }
    }
    Ok((extension_id, json!(SUPPORTED_PROTOCOL_VERSION)))
}

/// #2299: read the ExitStatus — a clean exit, a crash (non-zero code or a
/// signal), and stop()'s group kill are three different stories, and
/// `Exited`/`Killed` must not lie about which one happened.
fn outcome_from_status(status: ExitStatus) -> ExtensionStopOutcome {
    #[cfg(unix)]
    let signal = status.signal();
    #[cfg(not(unix))]
    let signal: Option<i32> = None;
    if status.success() {
        ExtensionStopOutcome::Exited {
            code: status.code(),
        }
    } else {
        ExtensionStopOutcome::Crashed {
            code: status.code(),
            signal,
        }
    }
}

/// The session watchdog (#2299): the ONLY reaper of the child process. It
/// polls `try_wait`, auto-restarts a crashed child (bounded by
/// MAX_RESTARTS), and reports the ExitStatus to `stop()` through a
/// buffered channel — a crash that preceded stop() still reports its true
/// outcome instead of a fabricated Killed.
#[allow(clippy::too_many_arguments)]
fn spawn_watchdog(
    session_id: String,
    executable: PathBuf,
    args: Vec<String>,
    handshake_params: Value,
    child: Child,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    dead: Arc<AtomicBool>,
    stopping: Arc<AtomicBool>,
    pid: Arc<AtomicUsize>,
    group: ProcessGroup,
    sessions: Arc<Mutex<HashMap<String, LiveSession>>>,
    status_tx: mpsc::Sender<Option<ExitStatus>>,
    generation: u64,
    spec: SandboxSpec,
) {
    tokio::spawn(async move {
        let mut child = child;
        pid.store(child.id().map_or(0, |id| id as usize), Ordering::SeqCst);
        let mut restarts = 0usize;
        loop {
            tokio::time::sleep(WATCHDOG_TICK).await;
            let status = match child.try_wait() {
                Ok(Some(st)) => Some(st),
                Ok(None) => None,
                // A wedged waitpid: report the death with an UNKNOWN
                // status rather than poll forever — and rather than
                // fabricate a clean exit (review round: fail-closed).
                Err(_) => {
                    let _ = status_tx.send(None).await;
                    return;
                }
            };
            let Some(status) = status else { continue };
            // The group sweep happens HERE, at the reap — the pid is
            // still unrecycled, so kill(-pgid) cannot hit a stranger's
            // group (stop() would race the recycling; #2300 review).
            // Grandchildren holding the pipes die with the child.
            // #2380 windows: TerminateJobObject on the session's job —
            // the same sweep, the job IS the group there.
            group.sweep();
            if stopping.load(Ordering::SeqCst) {
                // stop() owns the outcome — report, exit.
                let _ = status_tx.send(Some(status)).await;
                return;
            }
            // A crash the host did not ask for: bounded auto-restart, then
            // the session stays dead (list() hides it; stop() still gets
            // its outcome through the buffered status).
            dead.store(true, Ordering::SeqCst);
            if restarts >= MAX_RESTARTS {
                let _ = status_tx.send(Some(status)).await;
                return;
            }
            restarts += 1;
            match respawn_extension(
                &executable,
                &args,
                &handshake_params,
                &stderr_tail,
                &sessions,
                &session_id,
                generation,
                &spec,
                &group,
            )
            .await
            {
                Some(new_child) => {
                    child = new_child;
                    pid.store(child.id().map_or(0, |id| id as usize), Ordering::SeqCst);
                    dead.store(false, Ordering::SeqCst);
                }
                None => {
                    // Respawn failed (or stop() claimed the session
                    // mid-restart) — the report still goes out.
                    let _ = status_tx.send(Some(status)).await;
                    return;
                }
            }
        }
    });
}

/// Respawn a crashed child and re-handshake it; the registry entry's rpc
/// swaps on success (#2299 auto-restart). Returns the new child, or None
/// when the respawn or the handshake failed — the caller keeps the dead
/// session (the watcher then reports the original status).
// The argument count mirrors spawn_watchdog — the respawn needs the full
// session recipe (exe, args, params, tail, registry, id, generation, spec).
#[allow(clippy::too_many_arguments)]
async fn respawn_extension(
    executable: &Path,
    args: &[String],
    handshake_params: &Value,
    stderr_tail: &Arc<Mutex<VecDeque<String>>>,
    sessions: &Arc<Mutex<HashMap<String, LiveSession>>>,
    session_id: &str,
    generation: u64,
    spec: &SandboxSpec,
    group: &ProcessGroup,
) -> Option<Child> {
    // The SAME scratch survives the restart — sandbox state persists
    // across a crash (#2300). #2380: the respawned child joins the SAME
    // job — the sweep already terminated the dead child's members.
    let mut child = spawn_extension(executable, args, spec, group)
        .map_err(|e| ExtHostError::Spawn {
            message: format!("respawn extension process: {e}"),
        })
        .ok()?;
    let stderr = child.stderr.take()?;
    let stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    let drain = spawn_stderr_drain(stderr, Arc::clone(stderr_tail));
    let new_rpc = Arc::new(JsonRpcStdioClient::new(stdin, stdout));
    if handshake_extension(&new_rpc, handshake_params)
        .await
        .is_err()
    {
        drain.abort();
        return None;
    }
    // Swap the registry entry — unless stop() took it mid-restart, or a
    // NEW start() replaced the dead entry (generation mismatch): the new
    // child has no owner then; kill_on_drop takes it down. The previous
    // drain is aborted, not detached — a parked fd must not leak the task
    // (review round).
    let mut guard = sessions.lock().await;
    match guard.get_mut(session_id) {
        Some(sess) if sess.generation == generation => {
            let old_drain = std::mem::replace(&mut sess.drain, drain);
            old_drain.abort();
            sess.rpc = new_rpc;
            sess.respawns.fetch_add(1, Ordering::SeqCst);
        }
        _ => {
            drain.abort();
            return None;
        }
    }
    Some(child)
}

impl ExtensionHost {
    pub fn new() -> Self {
        Self::default()
    }

    /// #2563: attach the sandbox consent gate — the command layer
    /// creates it once and shares it with the UI; every direct launch
    /// then routes through the gate in `start`.
    pub fn with_consent(&self, consent: Arc<SandboxConsent>) -> Self {
        Self {
            consent: Some(consent),
            ..Self::default()
        }
    }

    /// #2563: the gate itself, for the command layer's dialog commands.
    pub fn consent(&self) -> Option<&Arc<SandboxConsent>> {
        self.consent.as_ref()
    }

    /// #2581: request the consent dialog for `executable`'s launch
    /// shape — the command-layer half of the handshake. Parses the
    /// manifest beside the executable and, for a DIRECT launch of a
    /// `network: none` manifest, parks the shared gate at `Pending` so
    /// the UI settles it BEFORE `start` reads the gate (the first-launch
    /// fix: `start`'s own `request_dialog` used to race the UI's
    /// pre-start pending-check, and `wait` self-released on the Pending
    /// `request_dialog` had just set). `false` = no dialog requested
    /// (no gate, enforced sandbox, network wanted, or already moved).
    pub fn request_consent(&self, executable: &Path) -> bool {
        let Some(consent) = &self.consent else {
            return false;
        };
        if sandbox::wraps_launch() {
            return false;
        }
        let unenforced = ExtensionManifest::find_near(executable)
            .ok()
            .flatten()
            .and_then(|(m, _)| m.sandbox)
            .is_some_and(|sandbox| !sandbox.wants_network());
        unenforced && consent.request_dialog()
    }

    /// #2563: the gate's view — `true` when a dialog is live (the UI
    /// must show it); `false` when no gate is attached, the policy is
    /// enforced, or the user already settled it.
    pub fn consent_pending(&self) -> bool {
        self.consent
            .as_ref()
            .is_some_and(|c| c.state() == ConsentState::Pending)
    }

    /// #2563: settle the dialog (approve/deny) — the parked start
    /// resumes with the outcome; denied keeps the R1-R3 sandbox_note as
    /// the only honesty signal.
    pub fn settle_consent(&self, approved: bool) {
        if let Some(consent) = &self.consent {
            consent.settle(approved);
        }
    }

    /// Spawn `executable` with `args`, run `system.handshake`, return session
    /// info. The session gains a watchdog (#2299): a crash is detected,
    /// auto-restarted (bounded), and reported through stop()/list()/call().
    pub async fn start(
        &self,
        session_id: String,
        executable: PathBuf,
        args: Vec<String>,
        handshake_params: Value,
    ) -> Result<ExtensionSessionInfo, ExtHostError> {
        // #2687: one start at a time — the dead-check→insert below is the
        // critical section. Two concurrent starts of the same id both passed
        // the dead-check and double-spawned; the loser's collect then killed
        // the winner's live child. The loser now re-checks under this lock
        // and returns AlreadyRunning.
        let _start = self.start_lock.lock().await;
        {
            let guard = self.sessions.lock().await;
            // A DEAD entry (crashed session awaiting stop()/restart) may be
            // replaced — only a live session collides (#2299).
            if let Some(existing) = guard.get(&session_id) {
                if !existing.dead.load(Ordering::SeqCst) {
                    return Err(ExtHostError::AlreadyRunning {
                        session_id: session_id.clone(),
                    });
                }
            }
        }

        // The manifest beside the executable (#2300): parsed, format- and
        // engine-validated; its id seeds the sandbox env and the handshake
        // pluginId fallback.
        let manifest = match ExtensionManifest::find_near(&executable) {
            Ok(found) => found,
            Err(message) => return Err(ExtHostError::Manifest { message }),
        };
        if let Some((m, _)) = &manifest {
            m.validate_engines(env!("CARGO_PKG_VERSION"))
                .map_err(|message| ExtHostError::Manifest { message })?;
        }

        // One generation per start — the watchdog's swap key AND the
        // scratch directory's uniqueness (#2299/#2300 review rounds).
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        // The pid Arc: seeded once the child exists — the unix sweep and
        // child_pid() read it (0 = the unseeded sentinel). Created FIRST
        // so every failure below drops only what it made: a failed job
        // creation leaks no scratch, a failed scratch creation drops an
        // empty job (#2380 security review).
        let pid = Arc::new(AtomicUsize::new(0));
        // #2575: the declared memory_mb is resolved HERE — before the Job
        // Object — because on Windows the job IS the enforcement point
        // (JOB_OBJECT_LIMIT_PROCESS_MEMORY, the RLIMIT_AS analogue). Same
        // host-side clamp as the pre_exec path below: positive-only filter,
        // the manifest cap (#2376 review pattern — a dev-catalog manifest
        // never passes the install/scan validation).
        let memory_mb = manifest
            .as_ref()
            .and_then(|(m, _)| m.sandbox.as_ref())
            .and_then(|s| s.permissions.as_ref())
            .and_then(|p| p.resources.as_ref())
            .and_then(|r| r.memory_mb)
            .filter(|mb| *mb > 0)
            .map(|mb| mb.min(super::manifest::MAX_SANDBOX_MEMORY_MB));
        // #2380: the session's group — Windows creates the Job Object
        // here (the sweep AND the app-quit kill hang off it, and #2575's
        // memory ceiling rides the same object); the unix sweep targets
        // the pid Arc (the setsid group IS the pid).
        #[cfg(unix)]
        let group = ProcessGroup::Pid(Arc::clone(&pid));
        #[cfg(windows)]
        let group = ProcessGroup::Job(Arc::new(ChildJob::create(memory_mb).map_err(|e| {
            ExtHostError::Spawn {
                message: format!("create job object: {e}"),
            }
        })?));
        // Per-session scratch: the child's cwd and read-write zone (#2300).
        // The generation rides the directory name — a restart under the
        // same session id gets a FRESH scratch, so the collect path below
        // can never remove the directory the new child is using.
        let scratch_key = format!("{session_id}_g{generation}");
        let scratch = sandbox::create_scratch(&scratch_key).map_err(|e| ExtHostError::Spawn {
            message: format!("create sandbox scratch: {e}"),
        })?;
        // #2376: the manifest's sandbox block drives the launch — the
        // network mode decides share-net, and a declared per-extension
        // timeout overrides the default call timeout for this session.
        let network = manifest
            .as_ref()
            .and_then(|(m, _)| m.sandbox.as_ref())
            .map(|sandbox| sandbox.wants_network())
            .unwrap_or(true);
        // #2563: a DIRECT launch of a `network: none` manifest cannot
        // enforce the policy — the consent gate decides whether the UI
        // already confirmed the launch shape (approve) or declined it
        // (the R1-R3 sandbox_note stays the only honesty signal). An
        // enforced sandbox needs no consent. The gate itself is
        // attached to the ONE shared ExtensionHost the driver session
        // clones too (#2581: not a driver-path special case) — the
        // driver path proceeds untouched only because driver
        // manifests never declare `network: none`. #2581: the UI
        // normally requested and settled the dialog BEFORE this start
        // (the command layer's `request_consent`); the request+park
        // below remains for racing starts and gate-less callers —
        // `wait` then returns the state another start landed, not a
        // fresh request's own Pending.
        let unenforced = !network && !sandbox::wraps_launch();
        if unenforced {
            if let Some(consent) = &self.consent {
                // Request the dialog (idempotent: racing starts see the
                // move to Pending and wait on the same notify) and park
                // until the UI settles it — bounded (CONSENT_PARK_
                // TIMEOUT): a gate nobody settles falls through to the
                // denied noted fallback instead of hanging the spawn.
                consent.request_dialog();
                let _ =
                    tokio::time::timeout(CONSENT_PARK_TIMEOUT, consent.wait()).await;
            }
        }
        // The manifest declares intent, not a blank cheque: a declared
        // timeout is clamped to a generous ceiling (a year would hang a
        // dead child's call for a year), the zero/negative case falls
        // back to the default (#2376 review).
        let call_timeout = manifest
            .as_ref()
            .and_then(|(m, _)| m.sandbox.as_ref())
            .and_then(|sandbox| sandbox.timeout_seconds())
            .filter(|secs| *secs > 0)
            .map(|secs| Duration::from_secs(secs.min(MAX_CALL_TIMEOUT_SECS) as u64))
            .unwrap_or(super::rpc::DEFAULT_TIMEOUT);
        // #2537: the manifest's resource block — `memory_mb` /
        // `max_open_files` are validated at install/scan; here they are
        // ENFORCED (unix: RLIMIT_AS / RLIMIT_NOFILE in the spawn's
        // pre_exec; windows: the job-object memory ceiling above, #2575 —
        // the declared fd budget in the env hint). Non-positive values are
        // treated as undeclared, like the #2376 timeout clamp.
        let resources = manifest
            .as_ref()
            .and_then(|(m, _)| m.sandbox.as_ref())
            .and_then(|s| s.permissions.as_ref())
            .and_then(|p| p.resources.as_ref());
        let spec = SandboxSpec {
            scratch,
            extension_root: manifest.as_ref().map(|(_, root)| root.clone()),
            plugin_id: manifest
                .as_ref()
                .map(|(m, _)| m.id.clone())
                .unwrap_or_else(|| session_id.clone()),
            network,
            // #2575: resolved and clamped ABOVE the job creation — the
            // job-object ceiling (windows) and the pre_exec RLIMIT_AS
            // (unix) share one source; the #2376 clamp pattern stands.
            memory_mb,
            max_open_files: resources
                .and_then(|r| r.max_open_files)
                .filter(|f| *f > 0)
                .map(|f| f.min(super::manifest::MAX_SANDBOX_MAX_OPEN_FILES)),
        };

        let mut child = match spawn_extension(&executable, &args, &spec, &group) {
            Ok(child) => child,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&spec.scratch);
                return Err(ExtHostError::Spawn {
                    message: format!("spawn extension process: {e}"),
                });
            }
        };

        // The handshake failure paths below abort the drain: the session
        // never lands in the registry, nothing would abort it for us (the
        // child's kill_on_drop closes the pipe, but an inherited fd could
        // keep it parked — #2023). Every error between scratch creation
        // and registry insert cleans the scratch up (review round).
        let (stderr, stdin, stdout) = match take_stdio(&mut child) {
            Ok(pipes) => pipes,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&spec.scratch);
                return Err(e);
            }
        };

        let stderr_tail: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_LINES)));
        // #2380 parity audit (security review R2/R3): the wrapped
        // launches ENFORCE a declared `network: none`; the direct path
        // cannot — the note rides a DEDICATED LiveSession field that
        // `stderr_tail()` prepends (the UI reads it via
        // ext_host_stderr_tail), NOT the bounded ring: a chatty
        // extension evicts the ring, and the honesty signal must
        // survive the eviction.
        let mut sandbox_notes: Vec<String> = Vec::new();
        if unenforced {
            sandbox_notes.push(String::from(
                "querya: sandbox — network policy 'none' is not enforced (direct launch)",
            ));
        }
        // #2537 review, #2575 revision: windows has no pre_exec — the fd
        // half stays the env-hint floor (a Job Object says nothing about
        // fds), so the honesty note REMAINS, now for `max_open_files`
        // alone. `memory_mb` is ENFORCED there via the job-object ceiling
        // (#2575), the RLIMIT_AS analogue. Unix applies the rlimits on
        // BOTH the wrapped and the direct path — pre_exec runs in the
        // spawn either way, and the note stays off.
        #[cfg(windows)]
        sandbox_notes.push(String::from(
            "querya: sandbox — max_open_files is advisory on windows (env fd-hint only; memory_mb is enforced via the job object)",
        ));
        let sandbox_note = (!sandbox_notes.is_empty()).then(|| sandbox_notes.join(" "));
        let drain = spawn_stderr_drain(stderr, Arc::clone(&stderr_tail));
        let rpc = Arc::new(JsonRpcStdioClient::new(stdin, stdout));

        // The handshake is HONEST (#2300, #2136): queryaVersion is THIS
        // build's version — a caller hardcode never wins; a found manifest
        // supplies the pluginId fallback.
        let mut handshake_params = if handshake_params.is_object() {
            handshake_params
        } else {
            json!({})
        };
        if let Some(obj) = handshake_params.as_object_mut() {
            obj.insert("queryaVersion".into(), json!(env!("CARGO_PKG_VERSION")));
            obj.entry("pluginId".to_owned())
                .or_insert_with(|| json!(spec.plugin_id));
        }

        let (extension_id, protocol_version) =
            match handshake_extension(&rpc, &handshake_params).await {
                Ok(pair) => pair,
                Err(e) => {
                    drain.abort();
                    let _ = std::fs::remove_dir_all(&spec.scratch);
                    return Err(e);
                }
            };

        let info = ExtensionSessionInfo {
            session_id: session_id.clone(),
            extension_id,
            protocol_version,
            executable: executable.display().to_string(),
        };

        let dead = Arc::new(AtomicBool::new(false));
        let stopping = Arc::new(AtomicBool::new(false));
        // Seed the pid NOW — the watchdog's first poll can land after
        // `start()` returns, and stop()/child_pid must never read 0.
        pid.store(child.id().map_or(0, |id| id as usize), Ordering::SeqCst);
        let (status_tx, status_rx) = mpsc::channel::<Option<ExitStatus>>(1);

        // The watchdog needs its own Arc (the session's copy moves into
        // the registry below) — respawn writes its drain into the SAME tail.
        let stderr_tail_wd = Arc::clone(&stderr_tail);
        let session_id_wd = session_id.clone();
        let scratch_for_session = spec.scratch.clone();
        let mut guard = self.sessions.lock().await;
        // insert() overwrites a dead entry from a previous crash cycle —
        // COLLECT it first (review round): abort its drain, sweep its
        // group (a dead child can leave grandchildren holding the pipes),
        // and remove its scratch. The old status_rx drops with it — the
        // old watcher's send simply fails.
        if let Some(old) = guard.remove(&session_id) {
            old.drain.abort();
            // #2380: the group sweep — unix kills the old pid's group,
            // Windows terminates the old job (its last handle closes
            // with the entry: KILL_ON_JOB_CLOSE finishes the job).
            // #2687: guarded on unix — the old child may already have been
            // reaped and its pid recycled; kill(-pgid) on the stranger's
            // group would SIGKILL an unrelated process.
            #[cfg(unix)]
            old.group.sweep_guarded(&old.pid);
            #[cfg(not(unix))]
            old.group.sweep();
            let _ = std::fs::remove_dir_all(&old.scratch);
        }
        guard.insert(
            session_id,
            LiveSession {
                info: info.clone(),
                call_timeout,
                rpc: Arc::clone(&rpc),
                stderr_tail,
                sandbox_note,
                drain,
                dead: Arc::clone(&dead),
                stopping: Arc::clone(&stopping),
                pid: Arc::clone(&pid),
                group: group.clone(),
                status_rx,
                generation,
                respawns: AtomicU64::new(0),
                scratch: scratch_for_session,
            },
        );
        drop(guard);

        spawn_watchdog(
            session_id_wd,
            executable,
            args,
            handshake_params,
            child,
            stderr_tail_wd,
            dead,
            stopping,
            pid,
            group,
            Arc::clone(&self.sessions),
            status_tx,
            generation,
            spec,
        );
        Ok(info)
    }

    /// Recent stderr lines captured from the extension process, oldest first
    /// — bounded diagnostics for the UI/dev console (#2023).
    pub async fn stderr_tail(&self, session_id: &str) -> Vec<String> {
        let guard = self.sessions.lock().await;
        match guard.get(session_id) {
            Some(session) => {
                // The honesty note rides AHEAD of the bounded ring (#2380):
                // eviction can never take it.
                let mut out: Vec<String> = session.sandbox_note.iter().cloned().collect();
                out.extend(session.stderr_tail.lock().await.iter().cloned());
                out
            }
            None => Vec::new(),
        }
    }

    /// #2575: the session's job-object per-process memory ceiling in
    /// bytes — the Windows-side proof that the manifest's `resources`
    /// landed as an ENFORCED job limit (`None` = the child vanished,
    /// `Some(0)` = the manifest declared none). Test surface for the
    /// windows runner gate; unix enforces via the pre_exec rlimit (#2567).
    #[cfg(windows)]
    pub async fn job_memory_limit(&self, session_id: &str) -> Option<usize> {
        let guard = self.sessions.lock().await;
        let session = guard.get(session_id)?;
        match &session.group {
            ProcessGroup::Job(job) => job.process_memory_limit().ok(),
        }
    }

    pub async fn call(
        &self,
        session_id: &str,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, ExtHostError> {
        let (rpc, dead, call_timeout) = {
            let guard = self.sessions.lock().await;
            let session = guard
                .get(session_id)
                .ok_or_else(|| ExtHostError::UnknownSession {
                    session_id: session_id.to_owned(),
                })?;
            (
                Arc::clone(&session.rpc),
                Arc::clone(&session.dead),
                session.call_timeout,
            )
        };
        if dead.load(Ordering::SeqCst) {
            // #2299: a fallen child is distinguishable from "method not
            // found" — the latter came back alive; this one never will.
            return Err(ExtHostError::Crashed {
                message: format!("extension process exited before {method}"),
            });
        }
        rpc.send_request_timeout(method, params, call_timeout)
            .await
            .map_err(|e: RpcError| {
                if rpc.reader_done() {
                    // The stream is terminal (EOF / oversize / read error):
                    // the failure is the process, not the method (#2299).
                    ExtHostError::Crashed { message: e.message }
                } else {
                    ExtHostError::Rpc {
                        message: e.message,
                        code: e.code,
                        data: e.data,
                    }
                }
            })
    }

    /// The current child pid of a session (#2299's group-kill target;
    /// updated on every auto-restart) — TEST surface only (#2688): the
    /// crash/restart tests kill the child by pid. The sandbox may put the
    /// child in a PID namespace, so host-visible pids come from HERE, not
    /// from the child; no UI consumer reads it.
    pub async fn child_pid(&self, session_id: &str) -> Option<u32> {
        let guard = self.sessions.lock().await;
        guard
            .get(session_id)
            .map(|s| s.pid.load(Ordering::SeqCst) as u32)
    }

    pub async fn stop(&self, session_id: &str) -> Result<ExtensionStopOutcome, ExtHostError> {
        let (rpc, stopping, group, mut status_rx, drain, scratch) = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .remove(session_id)
                .ok_or_else(|| ExtHostError::UnknownSession {
                    session_id: session_id.to_owned(),
                })?;
            (
                session.rpc,
                session.stopping,
                session.group,
                session.status_rx,
                session.drain,
                session.scratch,
            )
        };

        // #2679: set BEFORE the shutdown request — the child exits the
        // moment it answers, often before the flag would otherwise land;
        // the watchdog then reaps a clean exit as a stop (not a crash →
        // wasted respawn + a fabricated Killed on the status timeout).
        stopping.store(true, Ordering::SeqCst);

        let _ = rpc
            .send_request_timeout("system.shutdown", None, SHUTDOWN_TIMEOUT)
            .await;
        rpc.close().await;

        // The watchdog is the only reaper: it reports the ExitStatus. A
        // crash that preceded stop() already left the status BUFFERED in
        // the channel — the outcome reports Exited/Crashed, never a
        // fabricated Killed (#2299 done-when).
        let outcome = match tokio::time::timeout(SHUTDOWN_TIMEOUT, status_rx.recv()).await {
            Ok(Some(Some(status))) => {
                // The watchdog already swept the group at the reap —
                // sweeping again here would race a recycled pid.
                outcome_from_status(status)
            }
            // The status is UNKNOWN (wedged waitpid): report a crash —
            // fabricating Exited(0) would let a killed-by-signal corpse
            // read as a clean goodbye (review round). The group sweep
            // still runs: the grandchildren may be holding the pipes.
            Ok(Some(None)) => {
                group.sweep();
                ExtensionStopOutcome::Crashed {
                    code: None,
                    signal: None,
                }
            }
            // No report coming (the watcher died or never reaped): kill
            // the group and report what stop() knows.
            Ok(None) | Err(_) => {
                group.sweep();
                // Best effort: wait the short window for the post-kill
                // report, then report the kill either way.
                let _ = tokio::time::timeout(KILL_REPORT_TIMEOUT, status_rx.recv()).await;
                ExtensionStopOutcome::Killed
            }
        };
        // The child is gone; abort the drain even if an inherited stderr fd
        // (grandchild process) would keep it parked on read (#2023 review).
        drain.abort();
        // The sandbox scratch belonged to the session (#2300) — remove it;
        // best effort, a parked fd may only release it a moment later.
        let _ = std::fs::remove_dir_all(&scratch);
        Ok(outcome)
    }

    /// #2536: the session's watchdog-respawn counter — a value above the
    /// one a driver session recorded at connect time means the live child
    /// is fresh and holds no injected credentials yet. `None` once the
    /// session is gone.
    pub async fn respawn_count(&self, session_id: &str) -> Option<u64> {
        let guard = self.sessions.lock().await;
        guard
            .get(session_id)
            .map(|s| s.respawns.load(Ordering::SeqCst))
    }

    pub async fn list(&self) -> Vec<ExtensionSessionInfo> {
        let guard = self.sessions.lock().await;
        // #2299: a dead session is evicted from the list — it lingers in
        // the map only so stop() can still collect its outcome (and so a
        // restart under the same id replaces it).
        guard
            .values()
            .filter(|s| !s.dead.load(Ordering::SeqCst))
            .map(|s| s.info.clone())
            .collect()
    }

    /// #2687: liveness probe — `true` when a LIVE session is registered.
    /// A dead-but-uncollected entry (the watchdog flagged it, stop() has
    /// not drained it yet) does NOT count, so the driver manager's
    /// `is_alive` never reports a corpse as alive.
    pub async fn is_live(&self, session_id: &str) -> bool {
        let guard = self.sessions.lock().await;
        guard
            .get(session_id)
            .is_some_and(|s| !s.dead.load(Ordering::SeqCst))
    }

    /// #2687 (tests): mark the session's child dead without reaping it —
    /// the `is_alive` probe reads this flag.
    #[cfg(test)]
    pub async fn mark_dead(&self, session_id: &str) {
        let guard = self.sessions.lock().await;
        if let Some(session) = guard.get(session_id) {
            session.dead.store(true, Ordering::SeqCst);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two consent tests read the SAME process-global sandbox env
    /// knobs while the harness runs lib tests concurrently — the tokio
    /// mutex serialises them (Send guard: the tests may await while
    /// holding it) so each sees a deterministic `wraps_launch()`.
    static ENV_GUARD: OnceLock<Mutex<()>> = OnceLock::new();

    /// A fixture extension directory: the echo sidecar copied in under a
    /// manifest that declares (or not) `network: none` (#2563).
    fn fixture_dir(prefix: &str, network_none: bool) -> (std::path::PathBuf, std::path::PathBuf) {
        let echo_name = format!("querya-ext-echo{}", std::env::consts::EXE_SUFFIX);
        let echo = super::super::paths::sidecar_executable(&echo_name)
            .expect("echo sidecar — tauri-ci builds the package's bins before cargo test");
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(&echo, dir.join(&echo_name)).unwrap();
        let sandbox = if network_none {
            json!({ "permissions": { "network": { "mode": "none" } } })
        } else {
            json!({ "permissions": { "network": { "mode": "connection_host_only" } } })
        };
        let manifest = json!({
            "manifestVersion": 1,
            "id": "querya.ext-echo",
            "name": "Echo",
            "version": "1.0.0",
            "main": echo_name,
            "engines": { "querya_desktop": ">=0.1.0" },
            "sandbox": sandbox,
        });
        std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
        let exe = dir.join(&echo_name);
        (dir, exe)
    }

    /// #2563/#2581 positive: the REAL first-launch sequence — the gate
    /// starts `Fresh`, the command layer's `request_consent` (the UI's
    /// pre-start check) parks it at `Pending`, and a `start` running in
    /// that window PARKS on `wait` until the user settles: the child
    /// never spawns before the decision. Approve → the launch proceeds.
    #[tokio::test]
    async fn an_unenforced_network_policy_asks_consent_before_launching() {
        let _guard = ENV_GUARD.get_or_init(|| Mutex::new(())).lock().await;
        std::env::set_var("QUERYA_FORCE_NO_SANDBOX", "1");
        std::env::set_var("QUERYA_FORCE_SANDBOX", "");
        let (_dir, exe) = fixture_dir("querya-consent-ask", true);
        let consent = Arc::new(SandboxConsent::default());
        let host = ExtensionHost::new().with_consent(Arc::clone(&consent));

        // #2581: the first launch begins on a FRESH gate — the
        // pre-#2581 order read `consent_pending` here, saw false, and
        // skipped the dialog entirely.
        assert_eq!(consent.state(), ConsentState::Fresh);
        assert!(
            host.request_consent(&exe),
            "the command layer must request the dialog for network:none"
        );
        assert_eq!(consent.state(), ConsentState::Pending);

        // A start running while the dialog is unanswered PARKS — the
        // `Pending` request_dialog moved to no longer self-releases the
        // wait (#2581): the child stays spawned-less until settle.
        let mut launching = tokio::spawn({
            let host = host.clone();
            let exe = exe.clone();
            async move {
                host.start(
                    "consent-1".to_string(),
                    exe,
                    Vec::new(),
                    json!({ "pluginId": "querya.ext-echo" }),
                )
                .await
            }
        });
        let parked = tokio::time::timeout(Duration::from_millis(250), &mut launching)
            .await
            .is_err();
        assert!(parked, "an unanswered gate must park the start");

        // The UI settles — approve — and the parked start proceeds.
        consent.settle(true);
        let info = launching.await.expect("join").expect("start after consent");
        assert_eq!(info.extension_id, "querya.ext-echo");
        host.stop("consent-1").await.expect("stop");
        let _ = std::fs::remove_dir_all(_dir);
    }

    /// #2563 denied semantics: a declined dialog does NOT block the
    /// launch — the noted fallback (spawn without network, the R1-R3
    /// sandbox_note as the only honesty signal) still runs, and the gate
    /// never re-asks.
    #[tokio::test]
    async fn a_denied_consent_launches_with_the_noted_fallback() {
        let _guard = ENV_GUARD.get_or_init(|| Mutex::new(())).lock().await;
        std::env::set_var("QUERYA_FORCE_NO_SANDBOX", "1");
        std::env::set_var("QUERYA_FORCE_SANDBOX", "");
        let (_dir, exe) = fixture_dir("querya-consent-deny", true);
        let consent = Arc::new(SandboxConsent::default());
        let host = ExtensionHost::new().with_consent(Arc::clone(&consent));

        assert!(host.request_consent(&exe));
        consent.settle(false);
        let info = host
            .start(
                "consent-deny".to_string(),
                exe.clone(),
                Vec::new(),
                json!({ "pluginId": "querya.ext-echo" }),
            )
            .await
            .expect("a denied launch still spawns (the noted fallback)");
        assert_eq!(info.extension_id, "querya.ext-echo");
        // Denied is final — a second start never re-asks.
        assert!(!host.request_consent(&exe));
        assert_eq!(consent.state(), ConsentState::Denied);
        host.stop("consent-deny").await.expect("stop");
        let _ = std::fs::remove_dir_all(_dir);
    }

    /// #2563 negative: an ENFORCED sandbox (bwrap/seatbelt) never asks —
    /// the launch proceeds without touching the gate.
    ///
    /// The two force knobs are process-global env reads and the lib
    /// tests run concurrently in one process, so the pair takes a shared
    /// mutex and each test sets BOTH knobs — every reader then sees one
    /// deterministic answer (the direct path or the wrapped one)
    /// regardless of which test runs first.
    #[tokio::test]
    async fn an_enforced_sandbox_needs_no_consent() {
        let _guard = ENV_GUARD.get_or_init(|| Mutex::new(())).lock().await;
        std::env::set_var("QUERYA_FORCE_NO_SANDBOX", "");
        std::env::set_var("QUERYA_FORCE_SANDBOX", "1");
        let (_dir, exe) = fixture_dir("querya-consent-none", true);
        let consent = Arc::new(SandboxConsent::default());
        let host = ExtensionHost::new().with_consent(Arc::clone(&consent));
        // #2581: the command-layer request is a no-op too — an enforced
        // sandbox never asks, at either layer.
        assert!(!host.request_consent(&exe));
        let info = host
            .start(
                "consent-2".to_string(),
                exe.clone(),
                Vec::new(),
                json!({ "pluginId": "querya.ext-echo" }),
            )
            .await
            .expect("an enforced launch never parks on the gate");
        assert_eq!(info.extension_id, "querya.ext-echo");
        assert_eq!(consent.state(), ConsentState::Fresh);
        host.stop("consent-2").await.expect("stop");
        let _ = std::fs::remove_dir_all(_dir);
    }

    /// #2687: two CONCURRENT starts of the same session id — the pre-fix
    /// race let both pass the dead-check and double-spawn (the loser's
    /// collect then killed the winner's live child). The start lock makes
    /// the second one a clean AlreadyRunning; the first session survives.
    #[tokio::test]
    async fn concurrent_starts_of_one_id_reserve_one_session() {
        let (_dir, exe) = fixture_dir("querya-race-start", false);
        let host = ExtensionHost::new();
        let h1 = host.clone();
        let h2 = host.clone();
        let exe1 = exe.clone();
        let exe2 = exe.clone();
        let (r1, r2) = tokio::join!(
            h1.start(
                "race-1".to_string(),
                exe1,
                Vec::new(),
                json!({ "pluginId": "querya.ext-echo" }),
            ),
            h2.start(
                "race-1".to_string(),
                exe2,
                Vec::new(),
                json!({ "pluginId": "querya.ext-echo" }),
            ),
        );
        let first = r1.expect("first start");
        let second = r2.expect_err("second start must collide");
        assert_eq!(
            second,
            ExtHostError::AlreadyRunning {
                session_id: "race-1".into()
            },
            "the loser re-checks under the lock: {second:?}"
        );
        // The winner's child is alive and answers a ping.
        assert_eq!(
            host.call("race-1", "system.ping", None)
                .await
                .expect("ping"),
            json!("pong")
        );
        assert_eq!(first.extension_id, "querya.ext-echo");
        host.stop("race-1").await.expect("stop");
        let _ = std::fs::remove_dir_all(_dir);
    }

    /// #2771: an overlong multi-byte stderr line is cut at CHAR
    /// boundaries — no record seam may print U+FFFD, the per-record
    /// memory cap holds, and the ring's records reassemble the line.
    #[tokio::test]
    async fn overlong_stderr_line_cuts_at_char_boundaries() {
        let payload = "привіт ".repeat(1000); // multi-byte, far past the 4096-byte cap
        let mut bytes = payload.as_bytes().to_vec();
        bytes.push(b'\n');
        let tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let drain = spawn_stderr_drain(std::io::Cursor::new(bytes), Arc::clone(&tail));
        drain.await.expect("drain ends on EOF");
        let ring = tail.lock().await;
        assert!(
            ring.len() > 1,
            "an overlong line must span records: {}",
            ring.len()
        );
        for line in ring.iter() {
            assert!(
                !line.contains('\u{FFFD}'),
                "a record seam went lossy: {line:?}"
            );
            assert!(
                line.len() <= STDERR_MAX_LINE,
                "the per-record cap must hold: {}",
                line.len()
            );
        }
        assert_eq!(
            ring.iter().cloned().collect::<String>(),
            payload,
            "the records must reassemble the line"
        );
    }

    /// #2771 review round: take-exhaustion (carry fills the cap with
    /// bytes that can never form valid chars, e.g. a 0xFF run) is NOT
    /// EOF — the drain must flush the doomed stretch and keep reading,
    /// never stall with the child blocked on a full pipe.
    #[tokio::test]
    async fn an_invalid_utf8_stretch_cannot_stall_the_drain() {
        let mut bytes: Vec<u8> = vec![0xFF; 9000]; // > 2× the record cap
        bytes.extend_from_slice(b"tail\n");
        let tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let drain = spawn_stderr_drain(std::io::Cursor::new(bytes), Arc::clone(&tail));
        tokio::time::timeout(Duration::from_secs(5), drain)
            .await
            .expect("drain must consume the whole stream")
            .expect("join");
        let ring = tail.lock().await;
        assert!(
            ring.iter().any(|l| l.ends_with("tail")),
            "the stream tail must be reached: {ring:?}"
        );
    }
}
