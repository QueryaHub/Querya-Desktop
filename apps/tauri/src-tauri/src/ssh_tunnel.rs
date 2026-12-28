//! Local SSH port forwarding via `russh` (`ssh -L` parity for SQL drivers).

use russh::client::{self, Config};
use russh::keys::agent::client::AgentClient;
use russh::keys::known_hosts::{
    check_known_hosts, check_known_hosts_path, known_host_keys, known_host_keys_path,
    learn_known_hosts, learn_known_hosts_path,
};
use russh::keys::{
    decode_secret_key, load_secret_key, PrivateKeyWithHashAlg, PublicKeyOrCertificate,
};
use russh::{ChannelMsg, Disconnect};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use uuid::Uuid;

/// #2678: idle timings. A stock OpenSSH with `ClientAliveInterval=0` sends
/// nothing while idle, so the client keepalive must fire WELL before the
/// inactivity timeout — its replies reset the timer and the idle tunnel
/// survives instead of dying with `InactivityTimeout` after 5 minutes.
const INACTIVITY_TIMEOUT: Duration = Duration::from_secs(300);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(60);
/// #2687: transient accept-error budget — a failing accept retries with a
/// short backoff; only persistent failures kill the listener.
const MAX_ACCEPT_RETRIES: u32 = 3;
const ACCEPT_RETRY_BACKOFF: Duration = Duration::from_millis(500);

/// One ProxyJump hop of the chain (#2102): dialled through the previous
/// hop's direct-tcpip channel and authenticated with its OWN credentials
/// (per-hop keys/passwords).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshJumpHost {
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub private_key_passphrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelOpenRequest {
    pub bastion_host: String,
    pub bastion_port: u16,
    pub username: String,
    #[serde(default)]
    pub password: Option<String>,
    /// PEM / OpenSSH private key contents (session-only).
    #[serde(default)]
    pub private_key_pem: Option<String>,
    /// Path to a private key file on disk.
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub private_key_passphrase: Option<String>,
    /// Authenticate the bastion through the local ssh-agent (#2102):
    /// `$SSH_AUTH_SOCK` on unix, Pageant / the OpenSSH pipe on Windows.
    #[serde(default)]
    pub agent: bool,
    /// Ordered ProxyJump chain dialled BEFORE the bastion (#2102) — hop i+1
    /// rides hop i's direct-tcpip channel, so the tunnel reaches hosts only
    /// the innermost hop can see.
    #[serde(default)]
    pub jump_hosts: Vec<SshJumpHost>,
    /// Target host as seen from the bastion (often a private IP / `localhost`).
    pub remote_host: String,
    pub remote_port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelInfo {
    pub id: String,
    pub local_host: String,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
    /// #2034: the session died (server disconnect / inactivity timeout /
    /// relay failure). #2678: the session watcher prunes the row on death,
    /// so a flagged-dead row only ever surfaces once — `list` tells the
    /// truth instead of showing a zombie tunnel alive.
    pub dead: bool,
    /// #2034: the first relay/accept/session error the tunnel saw — the
    /// list output is the UI surface (was stderr-only). An error does NOT
    /// imply death: a per-connection relay failure leaves the tunnel alive
    /// (review round) — key liveness off `dead`.
    pub error: Option<String>,
}

/// Typed SSH boundary failures — the UI can branch on `kind`, not prose
/// (#2126; ConnectionError pattern). `AuthFailed` is the class the re-auth
/// dialog keys on (`isAuthError` markers).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SshTunnelError {
    /// The tunnel registry mutex was poisoned.
    Poisoned,
    /// Request/credential config rejected before any socket was opened.
    InvalidConfig { message: String },
    /// Authentication toward the bastion was rejected.
    AuthFailed { message: String },
    /// Connect / bind / local-addr failure toward the bastion.
    Connect { message: String },
    /// The forwarded channel or its pump hit an IO error.
    ChannelIo { message: String },
}

impl SshTunnelError {
    fn invalid_config(message: impl Into<String>) -> Self {
        Self::InvalidConfig {
            message: message.into(),
        }
    }
    fn auth_failed(message: impl Into<String>) -> Self {
        Self::AuthFailed {
            message: message.into(),
        }
    }
    fn connect(message: impl Into<String>) -> Self {
        Self::Connect {
            message: message.into(),
        }
    }
    fn channel_io(message: impl Into<String>) -> Self {
        Self::ChannelIo {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for SshTunnelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Poisoned => f.write_str("ssh tunnel registry lock poisoned"),
            Self::InvalidConfig { message } => f.write_str(message),
            Self::AuthFailed { message } => f.write_str(message),
            Self::Connect { message } => f.write_str(message),
            Self::ChannelIo { message } => f.write_str(message),
        }
    }
}

impl std::error::Error for SshTunnelError {}

struct ClientHandler {
    /// Pinned known_hosts file; `None` → the user's `~/.ssh/known_hosts`.
    known_hosts: Option<PathBuf>,
    host: String,
    port: u16,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // TOFU pinning (#2019): match the recorded key, learn it on first
        // contact, fail on a changed key (russh::Error::KeyChanged surfaces
        // through client::connect as a tunnel-open failure).
        let pubkey = server_public_key.public_key();
        let known = match &self.known_hosts {
            Some(path) => check_known_hosts_path(&self.host, self.port, &pubkey, path)?,
            None => check_known_hosts(&self.host, self.port, &pubkey)?,
        };
        if known {
            return Ok(true);
        }
        // `Ok(false)` also covers «host recorded with a different key
        // algorithm» — distinguish it from a truly unseen host so the pin
        // never widens silently (a stale RSA line would keep validating
        // alongside the new Ed25519 one via any()).
        let recorded = match &self.known_hosts {
            Some(path) => known_host_keys_path(&self.host, self.port, path)?,
            None => known_host_keys(&self.host, self.port)?,
        };
        if !recorded.is_empty() {
            return Err(russh::Error::KeyChanged {
                line: recorded.first().map(|(line, _)| *line).unwrap_or(1),
            });
        }
        match &self.known_hosts {
            Some(path) => learn_known_hosts_path(&self.host, self.port, &pubkey, path)?,
            None => learn_known_hosts(&self.host, self.port, &pubkey)?,
        }
        Ok(true)
    }
}

struct LiveTunnel {
    info: SshTunnelInfo,
    stop: Arc<AtomicBool>,
    /// #2292 R14: wakes the accept loop on close — no idle polling.
    stop_notify: Arc<tokio::sync::Notify>,
    accept_task: JoinHandle<()>,
    /// #2034 review: the session-death watcher — `retire` aborts it, so
    /// the task can never outlive the tunnel.
    watcher: JoinHandle<()>,
    /// The session chain (#2102): jump hosts first, the bastion LAST (the
    /// relay opens its forwards on it). Every handle is kept alive so an
    /// intermediate session outlives the channels it drives.
    sessions: Vec<Arc<client::Handle<ClientHandler>>>,
    /// #2034: set when the accept loop dies or a relay fails — `list`
    /// merges it into the info; the session watcher prunes the row on
    /// session death (#2678), `open` purges dead rows as the backstop.
    dead: Arc<AtomicBool>,
    /// The first error text (#2034) — the list surface.
    last_error: Arc<Mutex<Option<String>>>,
}

/// Stop a tunnel's tasks — `close` AND the dead purge (#2034) share it.
fn retire(live: LiveTunnel) {
    retire_async(live, false);
}

/// `join=true` (the `close_async` path): the caller waits for the
/// disconnect thread, so `close_async` never returns with the sessions
/// still unwinding. The synchronous `close` / purge paths keep `false` —
/// they may run on a runtime thread, where joining would park a worker.
fn retire_async(live: LiveTunnel, join: bool) {
    live.stop.store(true, Ordering::SeqCst);
    live.stop_notify.notify_waiters();
    live.accept_task.abort();
    live.watcher.abort();
    let sessions = live.sessions;
    // Disconnect off the caller's thread so `close` is safe from inside
    // `runtime::block_on` (nested block_on panics). The chain unwinds
    // bastion-first — `sessions` is jump-hosts-first (open order), so
    // reverse it: each intermediate session keeps its own channel.
    let joined = std::thread::spawn(move || {
        crate::connection::runtime::block_on(async move {
            for session in sessions.into_iter().rev() {
                let _ = session
                    .disconnect(Disconnect::ByApplication, "tunnel closed", "en")
                    .await;
            }
        });
    });
    if join {
        let _ = joined.join();
    }
}

/// In-memory tunnel registry managed by Tauri.
pub struct SshTunnelRegistry {
    /// The `Arc` half feeds the session-death pruner (#2678) — the watcher
    /// drops the dead row the moment the session task ends.
    inner: Arc<Mutex<HashMap<String, LiveTunnel>>>,
    /// Pinned host keys file; `None` → `~/.ssh/known_hosts`.
    known_hosts: Option<PathBuf>,
    /// #2678: idle session timings (test constructors shorten them).
    inactivity_timeout: Duration,
    keepalive_interval: Option<Duration>,
}

impl Default for SshTunnelRegistry {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            known_hosts: None,
            inactivity_timeout: INACTIVITY_TIMEOUT,
            keepalive_interval: Some(KEEPALIVE_INTERVAL),
        }
    }
}

impl SshTunnelRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Pin against a specific known_hosts file (tests; `None` = ~/.ssh).
    pub fn with_known_hosts(path: impl Into<PathBuf>) -> Self {
        Self {
            known_hosts: Some(path.into()),
            ..Self::default()
        }
    }

    pub fn open(&self, request: SshTunnelOpenRequest) -> Result<SshTunnelInfo, SshTunnelError> {
        crate::connection::runtime::block_on(self.open_async(request))
    }

    async fn open_async(
        &self,
        request: SshTunnelOpenRequest,
    ) -> Result<SshTunnelInfo, SshTunnelError> {
        validate(&request)?;
        let (info, live) = open_tunnel(
            request,
            self.known_hosts.clone(),
            self.inactivity_timeout,
            self.keepalive_interval,
            Arc::clone(&self.inner),
        )
        .await?;
        let mut guard = self.inner.lock().map_err(|_| SshTunnelError::Poisoned)?;
        // #2034: purge the dead rows first — a second open for the same
        // remote must not leak the dead first tunnel forever.
        let dead_ids: Vec<String> = guard
            .iter()
            .filter(|(_, t)| t.dead.load(Ordering::SeqCst))
            .map(|(id, _)| id.clone())
            .collect();
        for id in dead_ids {
            if let Some(live) = guard.remove(&id) {
                retire(live);
            }
        }
        guard.insert(info.id.clone(), live);
        Ok(info)
    }

    pub fn close(&self, id: &str) -> Result<bool, SshTunnelError> {
        // Detached on purpose (join=false): a blocking caller may sit on a
        // runtime thread — `retire` joins there and parks the worker. The
        // `open` purge path detaches for the same reason.
        match self.take_live(id)? {
            Some(live) => {
                retire_async(live, false);
                Ok(true)
            }
            None => Ok(false),
        }
    }

    /// Joins the disconnect thread before returning (#2687) — the async
    /// counterpart of [`Self::close`] for callers that must observe the
    /// tunnel fully retired. Safe from any context: the join happens on the
    /// caller's thread only when one exists, else handed to a blocking-pool
    /// thread like [`crate::connection::runtime::block_on_handed_off`].
    pub async fn close_async(&self, id: &str) -> Result<bool, SshTunnelError> {
        let removed = {
            let mut guard = self.inner.lock().map_err(|_| SshTunnelError::Poisoned)?;
            guard.remove(id)
        };
        let Some(live) = removed else {
            return Ok(false);
        };
        // #2687: join the disconnect thread — close_async() must not return
        // while the sessions still unwind. From inside a runtime context,
        // `thread::join` on a blocking-pool helper is the safe drive (the
        // runtime's own threads must not park on the join).
        if tokio::runtime::Handle::try_current().is_ok() {
            let _ = tokio::task::spawn_blocking(move || retire_async(live, true)).await;
        } else {
            retire_async(live, true);
        }
        Ok(true)
    }

    /// Remove the registry entry for `id` (the close/clear half). The
    /// poison propagates like every sibling lock — a silent `.ok()` would
    /// hide a logic fault behind a false "already gone" (#2687 review).
    fn take_live(&self, id: &str) -> Result<Option<LiveTunnel>, SshTunnelError> {
        let mut guard = self.inner.lock().map_err(|_| SshTunnelError::Poisoned)?;
        Ok(guard.remove(id))
    }

    pub fn list(&self) -> Result<Vec<SshTunnelInfo>, SshTunnelError> {
        let guard = self.inner.lock().map_err(|_| SshTunnelError::Poisoned)?;
        // #2034: merge the liveness flags — a stale `info.dead` would
        // report a zombie as alive.
        Ok(guard.values().map(|t| {
            let mut info = t.info.clone();
            info.dead = t.dead.load(Ordering::SeqCst);
            info.error = t.last_error.lock().ok().and_then(|g| g.clone());
            info
        }).collect())
    }
}

fn validate(req: &SshTunnelOpenRequest) -> Result<(), SshTunnelError> {
    if req.bastion_host.trim().is_empty() {
        return Err(SshTunnelError::invalid_config("bastion host is empty"));
    }
    if req.bastion_port == 0 {
        return Err(SshTunnelError::invalid_config("bastion port is 0"));
    }
    if req.username.trim().is_empty() {
        return Err(SshTunnelError::invalid_config("SSH username is empty"));
    }
    if req.remote_host.trim().is_empty() {
        return Err(SshTunnelError::invalid_config("remote host is empty"));
    }
    if req.remote_port == 0 {
        return Err(SshTunnelError::invalid_config("remote port is 0"));
    }
    for (i, hop) in req.jump_hosts.iter().enumerate() {
        if hop.host.trim().is_empty() {
            return Err(SshTunnelError::invalid_config(format!(
                "jump host #{i} host is empty"
            )));
        }
        if hop.port == 0 {
            return Err(SshTunnelError::invalid_config(format!(
                "jump host #{i} port is 0"
            )));
        }
        if hop.username.trim().is_empty() {
            return Err(SshTunnelError::invalid_config(format!(
                "jump host #{i} username is empty"
            )));
        }
        let has_password = hop
            .password
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let has_path = hop
            .private_key_path
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !has_password && !has_path {
            return Err(SshTunnelError::invalid_config(format!(
                "jump host #{i} auth requires a password or private key"
            )));
        }
    }
    let has_password = req
        .password
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let has_pem = req
        .private_key_pem
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let has_path = req
        .private_key_path
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if !has_password && !has_pem && !has_path && !req.agent {
        return Err(SshTunnelError::invalid_config(
            "SSH auth requires a password, private key, or agent",
        ));
    }
    Ok(())
}

/// Dial one hop of the chain (#2102): the first over a fresh TCP socket,
/// every later one through the previous session's direct-tcpip channel.
async fn connect_hop(
    config: &Arc<Config>,
    prev: Option<&client::Handle<ClientHandler>>,
    known_hosts: &Option<PathBuf>,
    host: &str,
    port: u16,
) -> Result<client::Handle<ClientHandler>, SshTunnelError> {
    let handler = ClientHandler {
        known_hosts: known_hosts.clone(),
        host: host.to_owned(),
        port,
    };
    let session = match prev {
        None => client::connect(config.clone(), (host, port), handler).await,
        Some(prev) => {
            let channel = prev
                .channel_open_direct_tcpip(host, u32::from(port), "127.0.0.1", 0)
                .await
                .map_err(|e| {
                    SshTunnelError::connect(format!("SSH forward toward {host}:{port} failed: {e}"))
                })?;
            client::connect_stream(config.clone(), channel.into_stream(), handler).await
        }
    };
    session.map_err(|e| SshTunnelError::connect(format!("SSH connect failed ({host}:{port}): {e}")))
}

async fn open_tunnel(
    request: SshTunnelOpenRequest,
    known_hosts: Option<PathBuf>,
    inactivity_timeout: Duration,
    keepalive_interval: Option<Duration>,
    // The registry map — the session watcher prunes the row on death (#2678).
    prune_map: Arc<Mutex<HashMap<String, LiveTunnel>>>,
) -> Result<(SshTunnelInfo, LiveTunnel), SshTunnelError> {
    // russh 0.67: client::Config is #[non_exhaustive] — default + mutate.
    let mut config = Config::default();
    config.nodelay = true;
    config.inactivity_timeout = Some(inactivity_timeout);
    // #2678: keepalive toward a silent fleet (ClientAliveInterval=0) —
    // the replies reset the inactivity timer, so the idle tunnel lives.
    config.keepalive_interval = keepalive_interval;
    let config = Arc::new(config);

    // #2102: dial the ProxyJump chain first — each hop through the previous
    // session's direct-tcpip channel; the bastion is the final hop. The
    // handles all stay alive in LiveTunnel::sessions.
    let mut sessions: Vec<Arc<client::Handle<ClientHandler>>> = Vec::new();
    for (i, hop) in request.jump_hosts.iter().enumerate() {
        let host = hop.host.trim().to_owned();
        let prev = sessions.last().cloned();
        let mut session = connect_hop(&config, prev.as_deref(), &known_hosts, &host, hop.port)
            .await
            .map_err(|e| match e {
                // Surface WHICH hop broke — the chain has no other context.
                SshTunnelError::Connect { message } => SshTunnelError::Connect {
                    message: format!("jump host #{i}: {message}"),
                },
                other => other,
            })?;
        authenticate_hop(&mut session, hop).await?;
        sessions.push(Arc::new(session));
    }

    let bastion_host = request.bastion_host.trim().to_owned();
    let prev = sessions.last().cloned();
    let mut session = connect_hop(
        &config,
        prev.as_deref(),
        &known_hosts,
        &bastion_host,
        request.bastion_port,
    )
    .await?;

    authenticate(&mut session, &request).await?;
    sessions.push(Arc::new(session));

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| SshTunnelError::connect(format!("bind local forward failed: {e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| SshTunnelError::connect(format!("local addr: {e}")))?;

    let id = Uuid::new_v4().to_string();
    let info = SshTunnelInfo {
        id: id.clone(),
        local_host: "127.0.0.1".into(),
        local_port: local_addr.port(),
        remote_host: request.remote_host.trim().to_owned(),
        remote_port: request.remote_port,
        // #2034: liveness starts alive — the accept loop / relays flag it.
        dead: false,
        error: None,
    };

    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);
    // The relay opens its forwards on the BASTION — the chain's last session.
    let handle = Arc::clone(sessions.last().expect("the bastion session"));
    let remote_host = info.remote_host.clone();
    let remote_port = info.remote_port;

    // #2292 R14: event-driven stop — the 400 ms accept timeout woke the
    // runtime every idle tick and added shutdown lag; the notify wakes
    // the loop the moment close() runs (abort() stays as the backstop).
    let stop_notify = Arc::new(tokio::sync::Notify::new());
    let accept_notify = Arc::clone(&stop_notify);
    // #2034: the liveness flags the accept loop and the relays write and
    // `list` reads — a dead session surfaces instead of a silent zombie.
    let dead = Arc::new(AtomicBool::new(false));
    let last_error = Arc::new(Mutex::new(None::<String>));
    // The accept loop's closure moves `handle`, `stop_flag` and
    // `stop_notify`; the watcher keeps its own clones.
    let watch_handle = Arc::clone(&handle);
    let watch_stop = Arc::clone(&stop_flag);
    let watch_notify = Arc::clone(&stop_notify);
    let accept_task = {
        let dead = Arc::clone(&dead);
        let last_error = Arc::clone(&last_error);
        // #2687: the backoff sleep stays wakeable by close.
        let accept_notify_retry = Arc::clone(&accept_notify);
        tokio::spawn(async move {
            // #2687: a transient accept error no longer kills the listener —
            // bounded retries with backoff; the tunnel dies only when the
            // errors persist (the status stays honest via `dead`).
            let mut accept_fails = 0u32;
            loop {
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                tokio::select! {
                    biased;
                    _ = accept_notify.notified() => break,
                    accepted = listener.accept() => match accepted {
                        Ok((socket, origin)) => {
                            accept_fails = 0;
                            let handle = Arc::clone(&handle);
                            let remote_host = remote_host.clone();
                            let relay_dead = Arc::clone(&dead);
                            let relay_error = Arc::clone(&last_error);
                            let probe = Arc::clone(&handle);
                            tokio::spawn(async move {
                                if let Err(e) =
                                    relay_one(handle, socket, origin, &remote_host, remote_port).await
                                {
                                    // #2034: surface the relay error
                                    // (first-wins), not stderr-only.
                                    eprintln!("ssh tunnel relay error: {e}");
                                    if let Ok(mut guard) = relay_error.lock() {
                                        if guard.is_none() {
                                            *guard = Some(e.to_string());
                                        }
                                    }
                                    // Review round: a per-connection failure
                                    // (client disconnect, remote reset) is NOT
                                    // the tunnel's death — the session watcher
                                    // below flags a real session death, so only
                                    // a failure on an already-closed session
                                    // kills the tunnel here.
                                    if probe.is_closed() {
                                        relay_dead.store(true, Ordering::SeqCst);
                                    }
                                }
                            });
                        }
                        Err(e) => {
                            // #2034/#2687: surface the error, but a transient
                            // failure (EMFILE, ECONNABORTED) retries instead of
                            // killing the listener — the watcher still flags a
                            // real session death. Bounded: after MAX_ACCEPT_
                            // RETRIES the tunnel dies as before.
                            eprintln!("ssh tunnel accept error: {e}");
                            if let Ok(mut guard) = last_error.lock() {
                                if guard.is_none() {
                                    *guard = Some(format!("accept: {e}"));
                                }
                            }
                            accept_fails += 1;
                            if accept_fails >= MAX_ACCEPT_RETRIES {
                                dead.store(true, Ordering::SeqCst);
                                break;
                            }
                            // Retry, but wake on close while backing off.
                            let _ = tokio::time::timeout(
                                ACCEPT_RETRY_BACKOFF,
                                accept_notify_retry.notified(),
                            )
                            .await;
                        }
                    },
                }
            }
        })
    };

    // #2034 review: the session-death watcher — a server disconnect or the
    // inactivity timeout closes the session, and relays only notice while
    // pumping a connection; this flags the tunnel dead while idle too.
    // russh's Handle exposes no awaitable close — poll `is_closed`.
    let session_watcher = {
        let dead = Arc::clone(&dead);
        let last_error = Arc::clone(&last_error);
        let watch = watch_handle;
        let stop_watcher = watch_stop;
        let stop_notify_watcher = watch_notify;
        // #2678: prune on death — when the session task ends, the row goes
        // with it, so `list` never shows a zombie tunnel again.
        let prune_id = id.clone();
        tokio::spawn(async move {
            loop {
                // #2034 review: bounded by the tunnel's lifetime — the
                // close notify (or the stop flag) ends the watcher even
                // when the session lingers.
                tokio::select! {
                    _ = stop_notify_watcher.notified() => break,
                    _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                }
                if stop_watcher.load(Ordering::SeqCst) {
                    break;
                }
                if watch.is_closed() {
                    dead.store(true, Ordering::SeqCst);
                    if let Ok(mut guard) = last_error.lock() {
                        if guard.is_none() {
                            *guard = Some("session closed".into());
                        }
                    }
                    // Prune on death (#2678): retire the row NOW — the
                    // frontend un-marks a missing id just the same (#2540
                    // review: missing IS the death).
                    if let Ok(mut guard) = prune_map.lock() {
                        if let Some(live) = guard.remove(&prune_id) {
                            retire(live);
                        }
                    }
                    break;
                }
            }
        })
    };

    let live = LiveTunnel {
        info: info.clone(),
        stop,
        stop_notify,
        accept_task,
        watcher: session_watcher,
        sessions,
        dead,
        last_error,
    };
    Ok((info, live))
}

async fn authenticate(
    session: &mut client::Handle<ClientHandler>,
    request: &SshTunnelOpenRequest,
) -> Result<(), SshTunnelError> {
    let user = request.username.trim();
    if request.agent {
        return auth_agent(session, user).await;
    }
    auth_with_creds(
        session,
        user,
        request.private_key_path.as_deref(),
        request.private_key_pem.as_deref(),
        request.private_key_passphrase.as_deref(),
        request.password.as_deref(),
    )
    .await
}

/// One jump hop of the chain (#2102): its own credentials, key-path or
/// password — a jump row carries no PEM (the form offers a key PATH only).
async fn authenticate_hop(
    session: &mut client::Handle<ClientHandler>,
    hop: &SshJumpHost,
) -> Result<(), SshTunnelError> {
    auth_with_creds(
        session,
        hop.username.trim(),
        hop.private_key_path.as_deref(),
        None,
        hop.private_key_passphrase.as_deref(),
        hop.password.as_deref(),
    )
    .await
}

/// The credential ladder shared by the bastion and every jump hop (#2102):
/// key path → key PEM → password, in that order.
async fn auth_with_creds(
    session: &mut client::Handle<ClientHandler>,
    user: &str,
    key_path: Option<&str>,
    key_pem: Option<&str>,
    passphrase: Option<&str>,
    password: Option<&str>,
) -> Result<(), SshTunnelError> {
    if let Some(path) = key_path.map(str::trim).filter(|s| !s.is_empty()) {
        let key = load_secret_key(Path::new(path), passphrase)
            .map_err(|e| SshTunnelError::invalid_config(format!("load private key: {e}")))?;
        return auth_publickey(session, user, key).await;
    }

    if let Some(pem) = key_pem.map(str::trim).filter(|s| !s.is_empty()) {
        let key = decode_secret_key(pem, passphrase)
            .map_err(|e| SshTunnelError::invalid_config(format!("parse private key: {e}")))?;
        return auth_publickey(session, user, key).await;
    }

    let password = password
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SshTunnelError::invalid_config("SSH password is empty"))?;

    let auth = session
        .authenticate_password(user, password)
        .await
        .map_err(|e| SshTunnelError::auth_failed(format!("SSH password auth failed: {e}")))?;
    if !auth.success() {
        return Err(SshTunnelError::auth_failed(
            "SSH password authentication rejected",
        ));
    }
    Ok(())
}

/// Authenticate the bastion through the local ssh-agent (#2102):
/// `$SSH_AUTH_SOCK` on unix, Pageant with the OpenSSH pipe as the fallback
/// on Windows.
async fn auth_agent(
    session: &mut client::Handle<ClientHandler>,
    user: &str,
) -> Result<(), SshTunnelError> {
    #[cfg(unix)]
    {
        let mut agent = AgentClient::connect_env().await.map_err(|e| {
            SshTunnelError::invalid_config(format!("ssh-agent (SSH_AUTH_SOCK): {e}"))
        })?;
        auth_via_agent(session, user, &mut agent).await
    }
    #[cfg(windows)]
    {
        if let Ok(mut agent) = AgentClient::connect_pageant().await {
            return auth_via_agent(session, user, &mut agent).await;
        }
        let mut agent = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent")
            .await
            .map_err(|e| {
                SshTunnelError::invalid_config(format!(
                    "ssh-agent (pageant or the OpenSSH pipe): {e}"
                ))
            })?;
        auth_via_agent(session, user, &mut agent).await
    }
}

/// Offer every identity the agent holds, in turn, until one succeeds
/// (#2102) — russh signs through the agent, the private keys never cross
/// the wire.
async fn auth_via_agent<S>(
    session: &mut client::Handle<ClientHandler>,
    user: &str,
    agent: &mut AgentClient<S>,
) -> Result<(), SshTunnelError>
where
    S: russh::keys::agent::client::AgentStream + Send + Unpin,
{
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| SshTunnelError::auth_failed(format!("ssh-agent identity list: {e}")))?;
    if identities.is_empty() {
        return Err(SshTunnelError::auth_failed(
            "the ssh-agent holds no identities",
        ));
    }
    let hash_alg = session
        .best_supported_rsa_hash()
        .await
        .map_err(|e| SshTunnelError::auth_failed(format!("SSH key hash negotiate: {e}")))?
        .flatten();
    for identity in identities {
        let auth = session
            .authenticate_publickey_with(user, identity.public_key().into_owned(), hash_alg, agent)
            .await
            .map_err(|e| SshTunnelError::auth_failed(format!("ssh-agent auth failed: {e}")))?;
        if auth.success() {
            return Ok(());
        }
    }
    Err(SshTunnelError::auth_failed(
        "SSH public key authentication rejected",
    ))
}

async fn auth_publickey(
    session: &mut client::Handle<ClientHandler>,
    user: &str,
    key: russh::keys::PrivateKey,
) -> Result<(), SshTunnelError> {
    let hash = session
        .best_supported_rsa_hash()
        .await
        .map_err(|e| SshTunnelError::auth_failed(format!("SSH key hash negotiate: {e}")))?
        .flatten();
    let auth = session
        .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
        .await
        .map_err(|e| SshTunnelError::auth_failed(format!("SSH publickey auth failed: {e}")))?;
    if !auth.success() {
        return Err(SshTunnelError::auth_failed(
            "SSH public key authentication rejected",
        ));
    }
    Ok(())
}

async fn relay_one(
    session: Arc<client::Handle<ClientHandler>>,
    mut stream: TcpStream,
    origin: std::net::SocketAddr,
    remote_host: &str,
    remote_port: u16,
) -> Result<(), SshTunnelError> {
    let mut channel = session
        .channel_open_direct_tcpip(
            remote_host,
            u32::from(remote_port),
            origin.ip().to_string(),
            u32::from(origin.port()),
        )
        .await
        .map_err(|e| SshTunnelError::channel_io(format!("direct-tcpip open failed: {e}")))?;

    let mut stream_closed = false;
    let mut buf = vec![0_u8; 65536];
    loop {
        tokio::select! {
            r = stream.read(&mut buf), if !stream_closed => {
                match r {
                    Ok(0) => {
                        stream_closed = true;
                        let _ = channel.eof().await;
                    }
                    Ok(n) => {
                        channel
                            .data(&buf[..n])
                            .await
                            .map_err(|e| SshTunnelError::channel_io(format!("channel write: {e}")))?;
                    }
                    Err(e) => return Err(SshTunnelError::channel_io(format!("local read: {e}"))),
                }
            }
            Some(msg) = channel.wait() => {
                match msg {
                    ChannelMsg::Data { ref data } => {
                        stream
                            .write_all(data)
                            .await
                            .map_err(|e| SshTunnelError::channel_io(format!("local write: {e}")))?;
                    }
                    ChannelMsg::Eof => {
                        if !stream_closed {
                            let _ = channel.eof().await;
                        }
                        break;
                    }
                    ChannelMsg::WindowAdjusted { .. } => {}
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            else => break,
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::{Auth, Handler as ServerHandler, Msg, Server as _, Session};
    use russh::{server, Channel, ChannelId};
    use tokio::io::AsyncWriteExt;

    #[test]
    fn validate_rejects_empty_host() {
        let err = validate(&SshTunnelOpenRequest {
            bastion_host: " ".into(),
            ..base_request()
        })
        .unwrap_err();
        assert!(err.to_string().contains("bastion host"));
    }

    /// The shared shape of the live tests — every case overrides the fields
    /// it cares about (`..base_request()`).
    fn base_request() -> SshTunnelOpenRequest {
        SshTunnelOpenRequest {
            bastion_host: "bastion".into(),
            bastion_port: 22,
            username: "u".into(),
            password: None,
            private_key_pem: None,
            private_key_path: None,
            private_key_passphrase: None,
            agent: false,
            jump_hosts: Vec::new(),
            remote_host: "db".into(),
            remote_port: 5432,
        }
    }

    #[test]
    fn validate_requires_credentials() {
        let err = validate(&base_request()).unwrap_err();
        assert!(err.to_string().contains("password, private key, or agent"));
    }

    #[test]
    fn validate_accepts_agent_auth() {
        let req = SshTunnelOpenRequest {
            agent: true,
            ..base_request()
        };
        validate(&req).expect("agent auth is a credential");
    }

    #[test]
    fn validate_rejects_incomplete_jump_host() {
        let req = SshTunnelOpenRequest {
            password: Some("p".into()),
            jump_hosts: vec![SshJumpHost {
                host: "jump".into(),
                port: 22,
                username: " ".into(),
                password: Some("p".into()),
                private_key_path: None,
                private_key_passphrase: None,
            }],
            ..base_request()
        };
        let err = validate(&req).unwrap_err();
        assert!(err.to_string().contains("jump host #0"), "{err}");

        // A jump without its own credential is rejected too — the per-hop
        // keys/passwords never fall through to the bastion's.
        let req = SshTunnelOpenRequest {
            password: Some("p".into()),
            jump_hosts: vec![SshJumpHost {
                host: "jump".into(),
                port: 22,
                username: "su".into(),
                password: None,
                private_key_path: None,
                private_key_passphrase: None,
            }],
            ..base_request()
        };
        let err = validate(&req).unwrap_err();
        assert!(err.to_string().contains("jump host #0"), "{err}");
    }

    #[derive(Clone)]
    struct ForwardServer;

    impl server::Server for ForwardServer {
        type Handler = Self;
        fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
            self.clone()
        }
    }

    impl ServerHandler for ForwardServer {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
            if user == "querya" && password == "tunnel" {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        /// The agent test signs with an arbitrary key — any `querya`
        /// publickey auth is accepted (#2102).
        async fn auth_publickey(
            &mut self,
            user: &str,
            _key: russh::server::VerifiedPublicKey<'_>,
        ) -> Result<Auth, Self::Error> {
            if user == "querya" {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            channel: Channel<Msg>,
            host_to_connect: &str,
            port_to_connect: u32,
            _originator_address: &str,
            _originator_port: u32,
            reply: server::ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            let target = format!("{host_to_connect}:{port_to_connect}");
            let mut remote = match TcpStream::connect(&target).await {
                Ok(s) => s,
                Err(e) => {
                    // Reject WITHOUT failing the session: the rejection is a
                    // per-connection outcome (#2034 review — the dead-port
                    // relay test relies on the session staying alive).
                    eprintln!("forward connect {target}: {e}");
                    reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                    return Ok(());
                }
            };
            reply.accept().await;
            let mut chan = channel.into_stream();
            tokio::spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut remote, &mut chan).await;
            });
            Ok(())
        }

        async fn channel_open_session(
            &mut self,
            _channel: Channel<Msg>,
            reply: server::ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn data(
            &mut self,
            _channel: ChannelId,
            _data: &[u8],
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            Ok(())
        }
    }

    fn temp_known_hosts(tag: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "querya-known-hosts-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::File::create(&path).ok();
        path
    }

    async fn spawn_echo_backend() -> (u16, JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    if let Ok(n) = sock.read(&mut buf).await {
                        if n > 0 {
                            let _ = sock.write_all(&buf[..n]).await;
                        }
                    }
                });
            }
        });
        (port, task)
    }

    async fn spawn_ssh_bastion() -> (u16, JoinHandle<()>) {
        let key =
            russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
                .unwrap();
        let mut config = server::Config::default();
        config.keys = vec![key];
        config.auth_rejection_time = Duration::from_millis(10);
        config.auth_rejection_time_initial = Some(Duration::from_millis(0));
        let config = Arc::new(config);
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let mut server = ForwardServer;
            let _ = server.run_on_socket(config, &socket).await;
        });
        // Give the accept loop a moment to start.
        tokio::time::sleep(Duration::from_millis(20)).await;
        (port, task)
    }

    #[test]
    fn live_password_forward_echo() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            eprintln!("skip ssh live test (QUERYA_SKIP_SSH)");
            return;
        }

        crate::connection::runtime::block_on(async {
            let (backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;

            // Give the bastion a beat to accept.
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("echo");
            let registry = SshTunnelRegistry::with_known_hosts(&known_hosts);
            let info = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    password: Some("tunnel".into()),
                    remote_host: "127.0.0.1".into(),
                    remote_port: backend_port,
                    ..base_request()
                })
                .await
                .expect("open tunnel");

            let mut client = TcpStream::connect(("127.0.0.1", info.local_port))
                .await
                .expect("connect local forward");
            client.write_all(b"ping-via-ssh").await.unwrap();
            let mut buf = [0u8; 32];
            let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut buf))
                .await
                .expect("read timeout")
                .expect("read");
            assert_eq!(&buf[..n], b"ping-via-ssh");

            assert!(registry.close(&info.id).unwrap());
            backend_task.abort();
            bastion_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    /// #2034: `list` merges the liveness flags — a dead row reports its
    /// state and the first error instead of pretending to be alive.
    #[test]
    fn dead_tunnel_surfaces_in_list() {
        crate::connection::runtime::block_on(async {
            let registry = SshTunnelRegistry::new();
            let live = LiveTunnel {
                info: SshTunnelInfo {
                    id: "t1".into(),
                    local_host: "127.0.0.1".into(),
                    local_port: 4000,
                    remote_host: "db".into(),
                    remote_port: 5432,
                    dead: false,
                    error: None,
                },
                stop: Arc::new(AtomicBool::new(false)),
                stop_notify: Arc::new(tokio::sync::Notify::new()),
                accept_task: tokio::spawn(async {}),
                watcher: tokio::spawn(async {}),
                sessions: Vec::new(),
                dead: Arc::new(AtomicBool::new(true)),
                last_error: Arc::new(Mutex::new(Some("relay died".into()))),
            };
            registry.inner.lock().unwrap().insert("t1".into(), live);

            let listed = registry.list().unwrap();
            assert_eq!(listed.len(), 1);
            assert!(listed[0].dead);
            assert_eq!(listed[0].error.as_deref(), Some("relay died"));
            assert!(registry.close("t1").unwrap());
        });
    }

    /// #2034: a relay failure surfaces the error text (the list surface,
    /// not stderr) without killing the tunnel; #2678: the session death that
    /// follows prunes the row from the registry instead of leaking it.
    #[test]
    fn dead_relay_tunnel_is_flagged_and_purged() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            return;
        }
        crate::connection::runtime::block_on(async {
            let (_backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            // A port nothing listens on — the bastion rejects the forward.
            let dead_port = {
                let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
                l.local_addr().unwrap().port()
            };
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("dead");
            let registry = SshTunnelRegistry::with_known_hosts(&known_hosts);
            let info = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    password: Some("tunnel".into()),
                    remote_host: "127.0.0.1".into(),
                    remote_port: dead_port,
                    ..base_request()
                })
                .await
                .expect("open tunnel");

            // Drive one relay: the local connect makes the accept loop
            // spawn relay_one, which fails on the dead remote. Review round:
            // a per-connection failure on a LIVE session surfaces the error
            // but does not kill the tunnel.
            let _client = TcpStream::connect(("127.0.0.1", info.local_port))
                .await
                .expect("connect local forward");
            let mut first_error: Option<String> = None;
            for _ in 0..60 {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if let Some(t) = registry
                    .list()
                    .unwrap()
                    .into_iter()
                    .find(|t| t.id == info.id)
                {
                    if t.error.is_some() {
                        first_error = t.error;
                        break;
                    }
                }
            }
            let err = first_error.expect("the relay error surfaces in the list");
            assert!(err.contains("direct-tcpip open failed"), "{err}");
            assert!(
                !registry
                    .list()
                    .unwrap()
                    .into_iter()
                    .find(|t| t.id == info.id)
                    .expect("row")
                    .dead,
                "a per-connection failure is not the tunnel's death"
            );

            // The session's death (the server goes away) is what retires the
            // tunnel — the watcher polls `is_closed` within its 200 ms tick
            // and PRUNES the row on death (#2678), so the registry stops
            // showing the zombie instead of flagging it.
            bastion_task.abort();
            let mut pruned = false;
            for _ in 0..60 {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if registry
                    .list()
                    .unwrap()
                    .into_iter()
                    .all(|t| t.id != info.id)
                {
                    pruned = true;
                    break;
                }
            }
            assert!(pruned, "the session watcher prunes the dead tunnel");

            // The registry holds only the fresh tunnel. The fresh bastion holds a
            // fresh random key — re-seed the TOFU file so the second open
            // learns it instead of failing KeyChanged.
            let (bastion2_port, bastion2_task) = spawn_ssh_bastion().await;
            std::fs::write(&known_hosts, "").unwrap();
            let info2 = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port: bastion2_port,
                    username: "querya".into(),
                    password: Some("tunnel".into()),
                    remote_host: "127.0.0.1".into(),
                    remote_port: dead_port,
                    ..base_request()
                })
                .await
                .expect("open tunnel 2");
            let listed = registry.list().unwrap();
            assert_eq!(listed.len(), 1, "the dead row was purged");
            assert_eq!(listed[0].id, info2.id);
            assert!(!listed[0].dead);

            registry.close(&info2.id).unwrap();
            backend_task.abort();
            bastion2_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    /// #2678: the keepalive keeps an idle tunnel alive — a 1 s inactivity
    /// timeout dies at ~1 s without keepalive replies; with them the tunnel
    /// survives well past the timeout, unflagged.
    #[test]
    fn keepalive_keeps_idle_tunnel_alive() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            return;
        }
        crate::connection::runtime::block_on(async {
            let (backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("keepalive");
            let registry = SshTunnelRegistry {
                known_hosts: Some(known_hosts.clone()),
                inactivity_timeout: Duration::from_secs(1),
                keepalive_interval: Some(Duration::from_millis(200)),
                ..Default::default()
            };
            let info = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    password: Some("tunnel".into()),
                    remote_host: "127.0.0.1".into(),
                    remote_port: backend_port,
                    ..base_request()
                })
                .await
                .expect("open tunnel");

            // Idle 2.5× the inactivity timeout — the keepalive replies keep
            // resetting it, so the session never hits InactivityTimeout.
            tokio::time::sleep(Duration::from_millis(2500)).await;
            let row = registry
                .list()
                .unwrap()
                .into_iter()
                .find(|t| t.id == info.id)
                .expect("the keepalive-alive tunnel is still listed");
            assert!(!row.dead, "the idle tunnel must not die without traffic");
            // And it still forwards after the idle stretch.
            let mut client = TcpStream::connect(("127.0.0.1", info.local_port))
                .await
                .expect("connect local forward");
            client.write_all(b"ping-after-idle").await.unwrap();
            let mut buf = [0u8; 32];
            let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut buf))
                .await
                .expect("read timeout")
                .expect("read");
            assert_eq!(&buf[..n], b"ping-after-idle");

            assert!(registry.close(&info.id).unwrap());
            backend_task.abort();
            bastion_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    /// #2678: a tunnel that idles PAST the inactivity timeout dies, and the
    /// session watcher prunes its registry row — `list` stops showing the
    /// dead tunnel instead of keeping a zombie forever.
    #[test]
    fn idle_tunnel_is_pruned_after_inactivity_timeout() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            return;
        }
        crate::connection::runtime::block_on(async {
            let (_backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("idle-prune");
            // No keepalive: the silent test server cannot save the session,
            // so the 400 ms inactivity timeout kills it while idle.
            let registry = SshTunnelRegistry {
                known_hosts: Some(known_hosts.clone()),
                inactivity_timeout: Duration::from_millis(400),
                keepalive_interval: None,
                ..Default::default()
            };
            let info = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    password: Some("tunnel".into()),
                    remote_host: "127.0.0.1".into(),
                    remote_port: 9,
                    ..base_request()
                })
                .await
                .expect("open tunnel");

            // Idle past the timeout: the session dies, the watcher flags it
            // dead and prunes the row (its own 200 ms poll included).
            let mut pruned = false;
            for _ in 0..60 {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if registry
                    .list()
                    .unwrap()
                    .into_iter()
                    .all(|t| t.id != info.id)
                {
                    pruned = true;
                    break;
                }
            }
            assert!(pruned, "the dead idle tunnel was pruned from the registry");

            backend_task.abort();
            bastion_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    #[test]
    fn open_rejects_bad_password() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            return;
        }
        crate::connection::runtime::block_on(async {
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            let known_hosts = temp_known_hosts("badpw");
            let registry = SshTunnelRegistry::with_known_hosts(&known_hosts);
            let err = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    password: Some("wrong".into()),
                    remote_host: "127.0.0.1".into(),
                    remote_port: 9,
                    ..base_request()
                })
                .await
                .unwrap_err();
            assert!(
                err.to_string().contains("rejected") || err.to_string().contains("auth"),
                "{err}"
            );
            bastion_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    #[test]
    fn tofu_first_open_learns_the_key() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            return;
        }
        crate::connection::runtime::block_on(async {
            let (backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("learn");
            let registry = SshTunnelRegistry::with_known_hosts(&known_hosts);
            let request = SshTunnelOpenRequest {
                bastion_host: "127.0.0.1".into(),
                bastion_port,
                username: "querya".into(),
                password: Some("tunnel".into()),
                remote_host: "127.0.0.1".into(),
                remote_port: backend_port,
                ..base_request()
            };

            let first = registry
                .open_async(SshTunnelOpenRequest {
                    remote_port: backend_port,
                    ..clone_request(&request)
                })
                .await
                .expect("first open");
            let content = std::fs::read_to_string(&known_hosts).unwrap();
            assert!(
                content.contains("127.0.0.1"),
                "known_hosts not learned: {content:?}"
            );

            // A second tunnel to the same key passes the pinned check.
            let second = registry
                .open_async(SshTunnelOpenRequest {
                    remote_port: backend_port,
                    ..clone_request(&request)
                })
                .await
                .expect("second open");

            assert!(registry.close(&first.id).unwrap());
            assert!(registry.close(&second.id).unwrap());
            backend_task.abort();
            bastion_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    #[test]
    fn tofu_changed_key_rejects_the_connection() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            return;
        }
        crate::connection::runtime::block_on(async {
            let (backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("changed");
            // Pre-learn a stranger key for the same host:port.
            let stranger =
                russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
                    .unwrap();
            learn_known_hosts_path(
                "127.0.0.1",
                bastion_port,
                stranger.public_key(),
                &known_hosts,
            )
            .unwrap();

            let registry = SshTunnelRegistry::with_known_hosts(&known_hosts);
            let err = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    password: Some("tunnel".into()),
                    remote_host: "127.0.0.1".into(),
                    remote_port: backend_port,
                    ..base_request()
                })
                .await
                .expect_err("changed key must fail");
            assert!(
                err.to_string().to_lowercase().contains("key changed"),
                "expected a key-changed failure, got: {err}"
            );

            backend_task.abort();
            bastion_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    #[test]
    fn tofu_different_algorithm_key_rejects() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            return;
        }
        crate::connection::runtime::block_on(async {
            let (backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("algomix");
            // The Ed25519 bastion meets a recorded RSA key: check() says
            // "no match", but the host IS recorded — the pin must fail,
            // not learn a second entry alongside.
            let stranger = russh::keys::PrivateKey::random(
                &mut rand::rng(),
                russh::keys::Algorithm::Rsa { hash: None },
            )
            .unwrap();
            learn_known_hosts_path(
                "127.0.0.1",
                bastion_port,
                stranger.public_key(),
                &known_hosts,
            )
            .unwrap();

            let registry = SshTunnelRegistry::with_known_hosts(&known_hosts);
            let err = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    password: Some("tunnel".into()),
                    remote_host: "127.0.0.1".into(),
                    remote_port: backend_port,
                    ..base_request()
                })
                .await
                .expect_err("different-algorithm key must reject");
            assert!(
                err.to_string().to_lowercase().contains("key changed"),
                "{err}"
            );
            // The pin must not widen: the RSA line survives, no Ed25519 entry appears.
            let content = std::fs::read_to_string(&known_hosts).unwrap();
            assert!(content.contains("ssh-rsa"), "RSA pin lost: {content:?}");
            assert!(!content.contains("ed25519"), "pin widened: {content:?}");

            backend_task.abort();
            bastion_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    fn clone_request(r: &SshTunnelOpenRequest) -> SshTunnelOpenRequest {
        SshTunnelOpenRequest {
            private_key_pem: None,
            private_key_path: None,
            private_key_passphrase: None,
            ..r.clone()
        }
    }

    /// #2102: a two-hop chain — jump → bastion → echo backend. The relay
    /// opens its forward on the bastion, reached THROUGH the jump's
    /// direct-tcpip channel.
    #[test]
    fn live_jump_chain_forward_echo() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            eprintln!("skip ssh live test (QUERYA_SKIP_SSH)");
            return;
        }
        crate::connection::runtime::block_on(async {
            let (backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            let (jump_port, jump_task) = spawn_ssh_bastion().await;
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("chain");
            let registry = SshTunnelRegistry::with_known_hosts(&known_hosts);
            let info = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    password: Some("tunnel".into()),
                    jump_hosts: vec![SshJumpHost {
                        host: "127.0.0.1".into(),
                        port: jump_port,
                        username: "querya".into(),
                        password: Some("tunnel".into()),
                        private_key_path: None,
                        private_key_passphrase: None,
                    }],
                    remote_host: "127.0.0.1".into(),
                    remote_port: backend_port,
                    ..base_request()
                })
                .await
                .expect("open chain tunnel");

            let mut client = TcpStream::connect(("127.0.0.1", info.local_port))
                .await
                .expect("connect local forward");
            client.write_all(b"ping-via-chain").await.unwrap();
            let mut buf = [0u8; 32];
            let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut buf))
                .await
                .expect("read timeout")
                .expect("read");
            assert_eq!(&buf[..n], b"ping-via-chain");

            assert!(registry.close(&info.id).unwrap());
            backend_task.abort();
            bastion_task.abort();
            jump_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
        });
    }

    /// `russh::keys::agent::server::serve` wants a `futures_util::Stream`
    /// of connections — `UnixListener` only implements the accept poll, so
    /// the test bridges it. tokio's unix types are cfg(unix)-gated (#2380:
    /// the windows clippy gate found them ungated).
    #[cfg(unix)]
    struct UnixListenerStream(tokio::net::UnixListener);

    #[cfg(unix)]
    impl futures_util::Stream for UnixListenerStream {
        type Item = std::io::Result<tokio::net::UnixStream>;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            match std::pin::Pin::new(&mut self.0).poll_accept(cx) {
                std::task::Poll::Ready(Ok((stream, _origin))) => {
                    std::task::Poll::Ready(Some(Ok(stream)))
                }
                std::task::Poll::Ready(Err(e)) => std::task::Poll::Ready(Some(Err(e))),
                std::task::Poll::Pending => std::task::Poll::Pending,
            }
        }
    }

    /// #2102: the bastion authenticates through a local ssh-agent — the
    /// agent server holds one Ed25519 identity, `SSH_AUTH_SOCK` points at it.
    #[test]
    #[cfg(unix)]
    fn live_agent_auth() {
        if std::env::var_os("QUERYA_SKIP_SSH").is_some() {
            return;
        }
        crate::connection::runtime::block_on(async {
            let dir = std::env::temp_dir().join(format!(
                "querya-agent-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let sock = dir.join("agent.sock");
            let listener = tokio::net::UnixListener::bind(&sock).unwrap();
            let agent_task = tokio::spawn(russh::keys::agent::server::serve(
                UnixListenerStream(listener),
                (),
            ));
            // Seed the agent with one identity before the tunnel asks it.
            let key =
                russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
                    .unwrap();
            let mut seed = AgentClient::connect_uds(&sock).await.unwrap();
            seed.add_identity(&key, &[]).await.unwrap();
            drop(seed);
            std::env::set_var("SSH_AUTH_SOCK", &sock);

            let (backend_port, backend_task) = spawn_echo_backend().await;
            let (bastion_port, bastion_task) = spawn_ssh_bastion().await;
            tokio::time::sleep(Duration::from_millis(50)).await;

            let known_hosts = temp_known_hosts("agent");
            let registry = SshTunnelRegistry::with_known_hosts(&known_hosts);
            let info = registry
                .open_async(SshTunnelOpenRequest {
                    bastion_host: "127.0.0.1".into(),
                    bastion_port,
                    username: "querya".into(),
                    agent: true,
                    remote_host: "127.0.0.1".into(),
                    remote_port: backend_port,
                    ..base_request()
                })
                .await
                .expect("open via agent");

            let mut client = TcpStream::connect(("127.0.0.1", info.local_port))
                .await
                .expect("connect local forward");
            client.write_all(b"ping-via-agent").await.unwrap();
            let mut buf = [0u8; 32];
            let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut buf))
                .await
                .expect("read timeout")
                .expect("read");
            assert_eq!(&buf[..n], b"ping-via-agent");

            assert!(registry.close(&info.id).unwrap());
            backend_task.abort();
            bastion_task.abort();
            agent_task.abort();
            let _ = std::fs::remove_file(&known_hosts);
            let _ = std::fs::remove_dir_all(&dir);
        });
    }
}
