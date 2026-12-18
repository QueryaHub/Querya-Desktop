//! SQLite driver via `rusqlite` (bundled libsqlite3).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::query::QueryEvent;
use rusqlite::{Connection, InterruptHandle, OpenFlags};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A streaming connection waits this long for the primary handle's writes to
/// finish (and vice versa) before surfacing "database is locked" (#2022).
const STREAM_BUSY_TIMEOUT: Duration = Duration::from_secs(5);
/// VM instructions between progress-handler deadline checks (#2279) —
/// the handler replaces the per-query polling watcher thread.
const PROGRESS_OPS: i32 = 1000;

pub struct SqliteSession {
    id: ConnectionId,
    /// On-disk path used to open this session (for diagnostics / UI).
    path: String,
    /// Audit C1: the primary handle opened read-only; stream handles OR
    /// this in so every handle rejects writes (#2236 review).
    read_only: bool,
    /// Shared so query streaming can hold the session Arc without the registry lock.
    conn: Arc<Mutex<Option<Connection>>>,
    /// Interrupt handles of the in-flight streams — one entry PER stream, so
    /// concurrent streams neither clobber nor clear each other's control and
    /// `disconnect` stops all of them (#2022 review). Shared across clones.
    stream_ctl: Arc<Mutex<Vec<Arc<InterruptHandle>>>>,
    /// Set by `disconnect` before it interrupts: a stream published after
    /// the drain sees this and stops itself (#2022 review TOCTOU).
    disconnecting: Arc<AtomicBool>,
    /// Cached streaming handles (#2279): open + busy_timeout + pragma were
    /// per query; a re-run paid them again. Keyed by (read-only flag) —
    /// #2687: per SLOT, not one shared slot, so an alternating ro/rw
    /// caller reuses both handles instead of re-opening the other one.
    stream_cache: Arc<Mutex<[Option<Connection>; 2]>>,
    /// Opens performed into [stream_cache] — test-visible reuse counter.
    stream_opens: Arc<AtomicUsize>,
}

impl SqliteSession {
    pub fn path(&self) -> &str {
        &self.path
    }

    /// Clone the session handle (shared connection Arc) for providers outside the registry lock.
    pub fn clone_handle(&self) -> Self {
        Self {
            id: self.id.clone(),
            path: self.path.clone(),
            read_only: self.read_only,
            conn: Arc::clone(&self.conn),
            stream_ctl: Arc::clone(&self.stream_ctl),
            disconnecting: Arc::clone(&self.disconnecting),
            stream_cache: Arc::clone(&self.stream_cache),
            stream_opens: Arc::clone(&self.stream_opens),
        }
    }

    /// The cached streaming-handle slot for a read-only flag (0 = rw,
    /// 1 = ro) — #2687.
    #[inline]
    fn stream_slot(&self, ro: bool) -> usize {
        usize::from(ro)
    }

    /// Opens performed into the streaming-handle cache (#2279).
    pub fn stream_opens(&self) -> usize {
        self.stream_opens.load(Ordering::SeqCst)
    }

    pub fn with_connection<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| ConnectionError::io("sqlite connection lock poisoned"))?;
        let conn = guard
            .as_mut()
            .ok_or_else(|| ConnectionError::Disconnected {
                id: self.id.clone(),
            })?;
        f(conn)
    }

    pub fn list_schemas(&self) -> ConnectionResult<Vec<String>> {
        self.with_connection(|c| super::sqlite_introspect::list_schemas(c))
    }

    pub fn list_tables(&self) -> ConnectionResult<Vec<super::introspect::SchemaObject>> {
        self.with_connection(|c| super::sqlite_introspect::list_tables(c))
    }

    pub fn list_columns(&self, table: &str) -> ConnectionResult<super::introspect::TableSchema> {
        self.with_connection(|c| super::sqlite_introspect::list_columns(c, table))
    }

    /// Flutter `databaseOverview` for the Overview / Database Info tab.
    pub fn database_overview(&self) -> ConnectionResult<super::sqlite_introspect::SqliteOverview> {
        self.with_connection(|c| super::sqlite_introspect::database_overview(c, &self.path))
    }

    /// Stream a query on a dedicated handle.
    ///
    /// `read_only` opens the stream handle without write access (MCP path —
    /// the database itself rejects accidental writes, defence in depth under
    /// the SQL-level read-only gate, #2026). It is ignored for `:memory:`:
    /// that branch runs on the primary handle anyway.
    ///
    /// `timeout_secs` (#2039): the preference's statement budget —
    /// `Some(secs)` replaces [`super::query_timeout`], `Some(0)` is "No
    /// limit", `None` keeps the global default (#2022).
    pub fn execute_streaming(
        &self,
        sql: &str,
        limit: Option<usize>,
        timeout_secs: Option<u64>,
        read_only: bool,
        // #2036: the stream's cancel flag — the progress handler interrupts
        // the VM when it is set (the sqlite interrupt path of the cancel
        // trio: pg cancel key / mysql KILL QUERY / sqlite interrupt).
        cancel: Option<Arc<AtomicBool>>,
        emit: impl FnMut(QueryEvent) -> ConnectionResult<()>,
    ) -> ConnectionResult<()> {
        // An in-memory database cannot be reopened — stream on the primary
        // handle and keep the mutex for the run. The stray-interrupt probe
        // below absorbs the one edge the deadline check cannot: the stream
        // finished within a tick of the deadline, the interrupt landed on an
        // idle connection, and the NEXT statement would eat it (#2022 review).
        if self.path == ":memory:" {
            return self.with_connection(|c| {
                let (result, fired) = stream_with_deadline(
                    c,
                    sql,
                    limit,
                    timeout_secs,
                    cancel.clone(),
                    emit,
                    &self.stream_ctl,
                    &self.disconnecting,
                );
                if fired {
                    // Run for EVERY fired deadline: the probe consumes
                    // exactly one latched interrupt and is harmless
                    // otherwise — gating on `is_ok()` could still leave a
                    // stray for the next statement (#2022 review).
                    let _ = c.query_row("SELECT 1", [], |_| Ok(()));
                }
                result
            });
        }
        // Gate like the siblings: a taken (disconnected) session must error,
        // not silently reopen (#2022 review).
        {
            let guard = self
                .conn
                .lock()
                .map_err(|_| ConnectionError::io("sqlite connection lock poisoned"))?;
            if guard.is_none() {
                return Err(ConnectionError::Disconnected {
                    id: self.id.clone(),
                });
            }
        }
        // A dedicated streaming handle keeps the primary connection — and
        // with it the UI grid on the same database — responsive while a long
        // stream runs (#2022). No CREATE flag: a vanished file errors
        // instead of being silently recreated, and the check is atomic with
        // the open (#2022 review TOCTOU). A read-only caller (MCP, #2026)
        // opens the handle without write access — the SQL guard stays the
        // first gate, this is the second.
        //
        // #2279: the handle is cached and reused — open + busy_timeout +
        // pragma used to be per query, and a re-run (sort/filter/refresh
        // after apply, several tabs) paid them again. The cache mutex is
        // held for the stream: concurrent streams serialize here, while the
        // primary handle — and with it the UI grid — stays free (#2022).
        let ro = read_only || self.read_only;
        // #2687: one cache slot PER (connection, ro/rw) flag — the old
        // single slot re-opened the other handle on every ro/rw
        // alternation.
        let slot = self.stream_slot(ro);
        let mut cached = self
            .stream_cache
            .lock()
            .map_err(|_| ConnectionError::io("sqlite stream cache lock poisoned"))?;
        // #2279 review TOCTOU: the taken-gate above reads the primary;
        // between that gate and this guard, disconnect() may have run and
        // drained the cache — re-check so a dead session cannot re-open
        // the stream handle behind its own back.
        if self.disconnecting.load(Ordering::SeqCst) {
            return Err(ConnectionError::Disconnected {
                id: self.id.clone(),
            });
        }
        if cached[slot].is_none() {
            let conn = Connection::open_with_flags(
                &self.path,
                if ro {
                    OpenFlags::SQLITE_OPEN_READ_ONLY
                } else {
                    OpenFlags::SQLITE_OPEN_READ_WRITE
                },
            )
            .map_err(ConnectionError::from)?;
            conn.busy_timeout(STREAM_BUSY_TIMEOUT)
                .map_err(ConnectionError::from)?;
            // Page cache is per-connection; WAL itself is file-level and
            // already set by the primary handle (#2052).
            conn.execute_batch("PRAGMA cache_size = -16384")
                .map_err(ConnectionError::from)?;
            self.stream_opens.fetch_add(1, Ordering::SeqCst);
            cached[slot] = Some(conn);
        }
        let stream_conn: &mut Connection = match cached[slot].as_mut() {
            Some(conn) => conn,
            None => unreachable!("cache filled above"),
        };
        let (result, _fired) = stream_with_deadline(
            stream_conn,
            sql,
            limit,
            timeout_secs,
            cancel.clone(),
            emit,
            &self.stream_ctl,
            &self.disconnecting,
        );
        result
    }
}

impl ConnectionSession for SqliteSession {
    fn id(&self) -> &ConnectionId {
        &self.id
    }

    fn driver(&self) -> DriverKind {
        DriverKind::Sqlite
    }

    fn disconnect(&self) -> ConnectionResult<()> {
        // Mark, then stop in-flight streams: file branches run on dedicated
        // connections, the :memory: branch holds the primary's mutex —
        // closing the primary alone would touch neither (#2022 review).
        self.disconnecting.store(true, Ordering::SeqCst);
        {
            let mut live = self
                .stream_ctl
                .lock()
                .map_err(|_| ConnectionError::io("sqlite stream-ctl lock poisoned"))?;
            for handle in live.iter() {
                handle.interrupt();
            }
            live.clear();
        }
        // #2279 review: a cached streaming handle pins the file lock and
        // the WAL read mark just like the primary — drain (and close) it
        // too, or a disconnected session keeps its fds alive. In-flight
        // streams hold the cache mutex for the stream, so this waits for
        // them; the interrupt above is what releases them. Cleanup runs to
        // the end and the first error is reported last — a failed cache
        // close must not skip the primary drain.
        let mut drain_error: Option<ConnectionError> = None;
        {
            match self.stream_cache.lock() {
                Ok(mut cache) => {
                    // #2687: drain BOTH slots — the ro and rw handles.
                    for slot in cache.iter_mut() {
                        if let Some(conn) = slot.take() {
                            if let Err((_, e)) = conn.close() {
                                drain_error = Some(ConnectionError::from(e));
                            }
                        }
                    }
                }
                Err(_) => {
                    drain_error = Some(ConnectionError::io("sqlite stream cache lock poisoned"));
                }
            }
        }
        {
            match self.conn.lock() {
                Ok(mut guard) => {
                    if let Some(conn) = guard.take() {
                        if let Err((_, e)) = conn.close() {
                            if drain_error.is_none() {
                                drain_error = Some(ConnectionError::from(e));
                            }
                        }
                    }
                }
                Err(_) => {
                    if drain_error.is_none() {
                        drain_error = Some(ConnectionError::io("sqlite connection lock poisoned"));
                    }
                }
            }
        }
        match drain_error {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

/// Open SQLite with a stable session id (saved profile id); `read_only`
/// opens the primary handle without write access (audit C1) — the SQL
/// guard stays the first gate for writes.
pub fn open_sqlite_with_id(
    path: impl AsRef<str>,
    id: ConnectionId,
    read_only: bool,
) -> ConnectionResult<SqliteSession> {
    let path = path.as_ref().trim();
    if path.is_empty() {
        return Err(ConnectionError::invalid_config("sqlite path is empty"));
    }
    if id.as_str().trim().is_empty() {
        return Err(ConnectionError::invalid_config("connection id is empty"));
    }

    let p = Path::new(path);
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(ConnectionError::io(format!(
                "parent directory does not exist: {}",
                parent.display()
            )));
        }
    }

    let conn = if read_only {
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?
    } else {
        Connection::open(path)?
    };
    // Both handles enforce the same lock-wait budget (#2022 review).
    conn.busy_timeout(STREAM_BUSY_TIMEOUT)
        .map_err(ConnectionError::from)?;
    // #2052: WAL + a sane page cache. WAL is file-level (persisted in the
    // header) and lets concurrent readers run while a writer holds the
    // write lock; best effort — a read-only or unwritable directory just
    // keeps the current journal mode.
    let _: String = conn
        .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
        .unwrap_or_default();
    conn.execute_batch("PRAGMA cache_size = -16384")
        .map_err(ConnectionError::from)?;
    conn.query_row("SELECT 1", [], |_| Ok(()))?;

    Ok(SqliteSession {
        id,
        path: path.to_owned(),
        read_only,
        conn: Arc::new(Mutex::new(Some(conn))),
        stream_ctl: Arc::new(Mutex::new(Vec::new())),
        disconnecting: Arc::new(AtomicBool::new(false)),
        stream_cache: Arc::new(Mutex::new([None, None])),
        stream_opens: Arc::new(AtomicUsize::new(0)),
    })
}

/// Clears the connection's progress handler on drop — panic-safe: a stale
/// deadline closure would interrupt the next statement on a cached stream
/// connection (#2279). The registration is a `&mut` borrow since rusqlite
/// 0.33+ (`progress_handler(&mut self)` — wave 3 #2451), so the guard owns
/// the mutable borrow for the run and hands the stream a shared view of
/// the same connection via [`ProgressHandlerGuard::connection`].
struct ProgressHandlerGuard<'a> {
    conn: &'a mut Connection,
}

impl<'a> ProgressHandlerGuard<'a> {
    fn new<F>(conn: &'a mut Connection, handler: F) -> ConnectionResult<Self>
    where
        F: FnMut() -> bool + Send + 'static,
    {
        // Fail-closed (security review, wave 3b): a registration error
        // would silently disable the deadline/cancel interrupt — the
        // wall-clock backstop bounds the deadline only, never the cancel
        // flag (#2036). Propagate instead of swallowing.
        conn.progress_handler(PROGRESS_OPS, Some(handler))
            .map_err(ConnectionError::from)?;
        Ok(Self { conn })
    }

    /// Shared access for the stream itself — a second shared reborrow of
    /// the guard's `&mut` is fine; going through the raw `c` would clash
    /// with the live mutable borrow.
    fn connection(&self) -> &Connection {
        self.conn
    }
}

impl Drop for ProgressHandlerGuard<'_> {
    fn drop(&mut self) {
        // Drop cannot propagate — a failed clear leaves the deadline
        // handler latched, but the next stream's registration overwrites
        // it, and the #2279 backstop bounds a handler-less run anyway.
        let _ = self.conn
            .progress_handler(PROGRESS_OPS, None::<fn() -> bool>);
    }
}

/// Run a stream, cancelling it through SQLite's interrupt handle when
/// [`super::query_timeout`] elapses (#2022). Returns the outcome plus
/// whether the deadline actually fired (the `:memory:` branch needs that
/// for the stray-interrupt probe).
///
/// The handle publishes into `ctl` for the duration of the run: concurrent
/// streams each own one entry, `disconnect` interrupts all of them, and a
/// stream published after the drain sees `gone` and stops itself (#2022
/// review). Since #2279 the deadline check lives in SQLite's progress
/// handler — it runs between VM instructions while the statement is live,
/// so there is no per-query watcher thread, and a latched interrupt cannot
/// poison the next statement on a cached connection: the handler only
/// fires while a statement is running and is cleared on scope exit.
#[allow(clippy::too_many_arguments)] // #2036: cancel joined the deadline plumbing
fn stream_with_deadline(
    c: &mut Connection,
    sql: &str,
    limit: Option<usize>,
    timeout_secs: Option<u64>,
    // #2036: the UI's cancel flag — interrupts the VM like a deadline.
    // Owned so the progress-handler closure can capture it ('static).
    cancel: Option<Arc<AtomicBool>>,
    mut emit: impl FnMut(QueryEvent) -> ConnectionResult<()>,
    ctl: &Arc<Mutex<Vec<Arc<InterruptHandle>>>>,
    gone: &Arc<AtomicBool>,
) -> (ConnectionResult<()>, bool) {
    // #2039: the preference's budget replaces the global default;
    // `Some(0)` is "No limit" — a deadline the clock never reaches.
    let timeout = match timeout_secs {
        Some(0) => Duration::from_secs(3_650 * 24 * 365),
        Some(secs) => Duration::from_secs(secs),
        None => super::query_timeout(),
    };
    let published = Arc::new(c.get_interrupt_handle());
    {
        let mut live = match ctl.lock() {
            Ok(guard) => guard,
            Err(_) => {
                return (
                    Err(ConnectionError::io("sqlite stream-ctl lock poisoned")),
                    false,
                )
            }
        };
        live.push(Arc::clone(&published));
    }
    // disconnect() may have drained before this publish — stop immediately.
    if gone.load(Ordering::SeqCst) {
        published.interrupt();
    }

    let deadline = Instant::now() + timeout;
    let fired = Arc::new(AtomicBool::new(false));
    let fired_watcher = Arc::clone(&fired);
    // #2036: a cancel interrupt is attributed like the deadline's — the
    // mapped error says "cancelled", not "timed out".
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancelled_watcher = Arc::clone(&cancelled);
    let cancel_probe = cancel.clone();
    let _handler = match ProgressHandlerGuard::new(c, move || {
        if Instant::now() >= deadline {
            fired_watcher.store(true, Ordering::SeqCst);
            true
        } else if cancel_probe.as_ref().is_some_and(|f| f.load(Ordering::SeqCst)) {
            cancelled_watcher.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }) {
        Ok(guard) => guard,
        // Fail-closed registration (security review, wave 3b): the run
        // never started, so there is nothing for the backstop to bound.
        Err(e) => return (Err(e), false),
    };
    // #2279 review: count emitted row batches AND completion events so
    // the backstop below can tell "the statement finished and produced
    // output of any kind" (keep the result — clobbering it would report
    // a timeout over a committed effect, DML included) from "the wall
    // clock ran out with nothing to show".
    let emitted = Arc::new(AtomicUsize::new(0));
    // #2459: a DML branch emits exactly one Done — with affected_rows
    // attached. The backstop must skip the relabel on that branch even
    // for a zero-affected DML (committed, but crossed the deadline in
    // prepare/busy-wait): no Done at all means the run never reached
    // its end, which is the only case the deadline owns.
    let dml_done = Arc::new(AtomicBool::new(false));
    let emit_counted = {
        let counter = Arc::clone(&emitted);
        let dml_flag = Arc::clone(&dml_done);
        move |event: QueryEvent| {
            if matches!(event, QueryEvent::Rows { .. } | QueryEvent::Done { .. }) {
                counter.fetch_add(1, Ordering::Relaxed);
            }
            if let QueryEvent::Done {
                affected_rows: Some(_),
                ..
            } = event
            {
                dml_flag.store(true, Ordering::SeqCst);
            }
            emit(event)
        }
    };
    let result =
        super::sqlite_query::execute_streaming(_handler.connection(), sql, limit, None, emit_counted);
    drop(_handler);
    // #2279 review backstop: the progress handler only fires inside the
    // VDBE loop — a statement parked in prepare or busy-wait would run
    // unbounded. When the wall clock ran out without a handler interrupt,
    // report the deadline like the interrupt path does.
    let backstop =
        !fired.load(Ordering::SeqCst) && !gone.load(Ordering::SeqCst) && Instant::now() >= deadline;
    {
        let mut live = match ctl.lock() {
            Ok(guard) => guard,
            Err(_) => {
                // The stream outcome outranks a poisoned control lock —
                // still report the poison, without losing the result.
                // The backstop rides along: a deadline that elapsed
                // without a handler interrupt must not be masked by the
                // poison on this path either.
                return (
                    Err(ConnectionError::io("sqlite stream-ctl lock poisoned")),
                    fired.load(Ordering::SeqCst) || backstop,
                );
            }
        };
        live.retain(|h| !Arc::ptr_eq(h, &published));
    }
    let fired_now = fired.load(Ordering::SeqCst) || backstop;
    let mapped = match result {
        // rusqlite surfaces the interrupt as a plain "interrupted" — say
        // what actually happened instead. Attribution: when the session was
        // disconnecting, the interrupt may be the disconnect's, not the
        // deadline's (#2022 review watcher TOCTOU) — keep the generic
        // error there instead of mislabelling it a timeout.
        Err(ConnectionError::Driver { message, .. })
            if fired_now && !gone.load(Ordering::SeqCst) && message.contains("interrupt") =>
        {
            Err(ConnectionError::driver(
                DriverKind::Sqlite,
                format!(
                    "query timed out after {}s (statement interrupted)",
                    timeout.as_secs()
                ),
            ))
        }
        // #2036: the UI's cancel interrupts the same way — label it.
        Err(ConnectionError::Driver { message, .. })
            if cancelled.load(Ordering::SeqCst)
                && !gone.load(Ordering::SeqCst)
                && message.contains("interrupt") =>
        {
            Err(ConnectionError::driver(
                DriverKind::Sqlite,
                "query cancelled (statement interrupted)".to_string(),
            ))
        }
        other => other,
    };
    // The backstop deadline outranks a clean finish — but only when the
    // stream produced nothing visible: a statement that emitted rows
    // finished and committed its effect, and relabelling that as a
    // timeout would report a deadline over committed work. Nothing
    // emitted + deadline elapsed = the unbounded run the handler cannot
    // see, reported as the timeout it became.
    // #2459: the DML Done branch is exempt — a zero-output DML that
    // committed but crossed the deadline inside prepare/busy-wait emits
    // its Done, and relabelling THAT as a timeout made the retry run the
    // committed work a second time. A DML without Done never reached its
    // end, so the relabel stays correct for it.
    let mapped = if backstop
        && mapped.is_ok()
        && emitted.load(Ordering::Relaxed) == 0
        && !dml_done.load(Ordering::SeqCst)
    {
        Err(ConnectionError::driver(
            DriverKind::Sqlite,
            format!(
                "query timed out after {}s (deadline elapsed)",
                timeout.as_secs()
            ),
        ))
    } else {
        mapped
    };
    (mapped, fired_now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::manager::{ConnectionConfig, ConnectionManager, ConnectionRegistry};
    use std::sync::mpsc;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_db() -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("querya_sqlite_test_{nanos}.db"))
    }

    #[test]
    fn open_and_disconnect_temp_db() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");
        assert_eq!(session.driver(), DriverKind::Sqlite);
        assert_eq!(session.path(), path_str);
        session.disconnect().expect("disconnect");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn empty_path_is_invalid_config() {
        match open_sqlite_with_id("  ", ConnectionId::new(), false) {
            Err(ConnectionError::InvalidConfig { .. }) => {}
            Err(e) => panic!("expected InvalidConfig, got {e}"),
            Ok(_) => panic!("expected error for empty path"),
        }
    }

    #[test]
    fn registry_sqlite_round_trip() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        let reg = ConnectionRegistry::with_builtin_drivers();
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: path_str.clone(),
                id: None,
                read_only: false,
            })
            .expect("connect");
        assert!(reg.is_connected(&id));
        assert_eq!(reg.driver_of(&id), Some(DriverKind::Sqlite));
        reg.disconnect(&id).expect("disconnect");
        assert!(!reg.is_connected(&id));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn registry_introspect_fixture() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL);")
                .unwrap();
        }
        let reg = ConnectionRegistry::with_builtin_drivers();
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: path_str,
                id: None,
                read_only: false,
            })
            .expect("connect");
        let schemas = reg.with_sqlite(&id, |s| s.list_schemas()).expect("schemas");
        assert_eq!(schemas, vec!["main".to_string()]);
        let tables = reg.with_sqlite(&id, |s| s.list_tables()).expect("tables");
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].name, "t");
        let cols = reg
            .with_sqlite(&id, |s| s.list_columns("t"))
            .expect("columns");
        assert_eq!(cols.primary_keys, vec!["id".to_string()]);
        assert_eq!(cols.columns.len(), 2);
        reg.disconnect(&id).unwrap();
        let _ = std::fs::remove_file(&path);
    }

    /// Deterministic heavy workload for the timeout/concurrency tests (#2022):
    /// a recursive CTE counted over millions of rows. 30M, not 3M: the
    /// windows runner finishes 3M inside the 1s budget, so the timeout
    /// test's premise (the CTE outlasts the budget) was runner-speed
    /// dependent — 30M keeps a several-fold margin on every runner.
    const HEAVY_CTE: &str = concat!(
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL ",
        "SELECT x + 1 FROM cnt WHERE x < 30000000) ",
        "SELECT count(*) FROM cnt"
    );

    #[test]
    fn streaming_timeout_interrupts_slow_query() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");
        // The env knob is read per query — a 1s budget against a multi-second
        // CTE must interrupt through the handle, not hang. The guard keeps
        // the knob from racing the parallel pg/mysql timeout tests.
        let result = crate::connection::with_query_timeout_env("1", || {
            session.execute_streaming(HEAVY_CTE, None, None, false, None, |_| Ok(()))
        });
        match result {
            Err(ConnectionError::Driver { driver, message }) => {
                assert_eq!(driver, DriverKind::Sqlite);
                assert!(
                    message.contains("timed out"),
                    "unexpected message: {message}"
                );
            }
            Err(other) => panic!("expected a timeout error, got {other}"),
            Ok(()) => panic!("expected the multi-million-row CTE to exceed 1s"),
        }
        let _ = std::fs::remove_file(&path);
    }

    /// #2036: a mid-stream cancel interrupts the heavy CTE through the
    /// progress handler — the mapped error says "cancelled".
    #[test]
    fn cancel_interrupts_slow_query() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        let setter = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            flag.store(true, Ordering::SeqCst);
        });
        // The default 30 s budget is far out — the 300 ms cancel wins.
        let result =
            session.execute_streaming(HEAVY_CTE, None, None, false, Some(cancel), |_| Ok(()));
        setter.join().unwrap();
        match result {
            Err(ConnectionError::Driver { message, .. }) => {
                assert!(
                    message.contains("cancelled"),
                    "unexpected message: {message}"
                );
            }
            other => panic!("expected a cancel error, got {other:?}"),
        }
        let _ = std::fs::remove_file(&path);
    }

    /// #2279: a re-run reuses the cached streaming handle — two streams,
    /// one open.
    #[test]
    fn stream_handle_is_reused_across_runs() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");
        session
            .execute_streaming("SELECT 1", None, None, false, None, |_| Ok(()))
            .unwrap();
        session
            .execute_streaming("SELECT 2", None, None, false, None, |_| Ok(()))
            .unwrap();
        assert_eq!(
            session.stream_opens(),
            1,
            "the second run must reuse the handle"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn grid_access_during_stream_is_not_blocked_by_the_mutex() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");

        let (tx, rx) = mpsc::channel();
        let heavy = session.clone_handle();
        let streamer = std::thread::spawn(move || {
            let outcome = heavy.execute_streaming(HEAVY_CTE, None, None, false, None, |_| Ok(()));
            let _ = tx.send(outcome.is_ok());
        });

        // The primary handle must answer while the stream runs — a grid
        // refresh mid-stream used to queue behind the shared connection
        // mutex for the whole stream (#2022).
        let tables = session.list_tables().expect("list_tables during stream");
        assert!(tables.is_empty());

        // …and the stream is still running: list_tables did NOT wait for it.
        assert!(
            rx.recv_timeout(Duration::from_millis(50)).is_err(),
            "the stream finished before the grid call returned — \
             it was serialized behind the mutex"
        );
        let _ = streamer.join();
        let _ = std::fs::remove_file(&path);
    }

    /// #2026: an external writer holding the write lock must not produce an
    /// instant SQLITE_BUSY — the user connection waits its busy_timeout
    /// budget instead.
    #[test]
    fn external_writer_makes_the_grid_wait_not_fail() {
        let path = temp_db();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);")
                .unwrap();
        }
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");

        // An external writer opens the same file and holds RESERVED for a
        // while (BEGIN IMMEDIATE takes the write lock up front). The channel
        // handshake keeps the test deterministic: the stream only starts
        // once the writer demonstrably holds the lock.
        let writer_path = path.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let releaser = std::thread::spawn(move || {
            let writer = Connection::open(&writer_path).unwrap();
            writer.execute_batch("BEGIN IMMEDIATE").unwrap();
            ready_tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(300));
            writer.execute_batch("COMMIT").unwrap();
        });
        ready_rx.recv().expect("writer signals it holds the lock");

        // The grid write path (stream handle) must wait for the external
        // writer instead of failing instantly.
        let started = Instant::now();
        session
            .execute_streaming("INSERT INTO t (id, v) VALUES (1, 'x')", None, None, false, None, |_| {
                Ok(())
            })
            .expect("write must wait for the external writer, not BUSY");
        let waited = started.elapsed();
        releaser.join().unwrap();
        assert!(
            waited >= Duration::from_millis(200),
            "expected a lock wait, only waited {waited:?}"
        );
        let _ = std::fs::remove_file(&path);
    }

    /// #2052: pragmas are applied at open — WAL is file-level, the page
    /// cache is raised above SQLite's 2 MB default.
    #[test]
    fn pragmas_applied_on_open() {
        let path = temp_db();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);")
                .unwrap();
        }
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");
        let mode: String = session
            .with_connection(|c| {
                c.query_row("PRAGMA journal_mode", [], |r| r.get(0))
                    .map_err(ConnectionError::from)
            })
            .expect("pragma journal_mode");
        assert_eq!(mode.to_lowercase(), "wal", "WAL must be on after open");
        let cache: i64 = session
            .with_connection(|c| {
                c.query_row("PRAGMA cache_size", [], |r| r.get(0))
                    .map_err(ConnectionError::from)
            })
            .expect("pragma cache_size");
        assert_eq!(cache, -16384, "page cache must be the configured budget");
        session.disconnect().unwrap();
        let _ = std::fs::remove_file(&path);
    }

    /// #2052: with WAL on, a reader runs while an external writer holds an
    /// open write transaction — no instant BUSY, no waiting.
    #[test]
    fn wal_reader_runs_during_an_external_writer() {
        let path = temp_db();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);
                 INSERT INTO t VALUES (1, 'committed');",
            )
            .unwrap();
        }
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");

        // External writer: BEGIN IMMEDIATE + INSERT, left uncommitted.
        let writer_path = path.clone();
        let releaser = std::thread::spawn(move || {
            let writer = Connection::open(&writer_path).unwrap();
            writer.execute_batch("BEGIN IMMEDIATE").unwrap();
            writer
                .execute_batch("INSERT INTO t VALUES (2, 'pending')")
                .unwrap();
            std::thread::sleep(Duration::from_millis(300));
            writer.execute_batch("COMMIT").unwrap();
        });

        // The reader must NOT serialize behind the write transaction: it
        // reads the pre-transaction snapshot and finishes immediately.
        let started = Instant::now();
        session
            .execute_streaming("SELECT v FROM t", None, None, false, None, |_| Ok(()))
            .expect("read must not BUSY behind the writer");
        let waited = started.elapsed();
        releaser.join().unwrap();
        assert!(
            waited < Duration::from_millis(250),
            "WAL readers must not wait for the writer, waited {waited:?}"
        );
        session.disconnect().unwrap();
        let _ = std::fs::remove_file(&path);
    }

    /// #2459: the backstop may only relabel a run the DML never reached
    /// — a DML whose Done emitted keeps its result. Driven through the
    /// real `stream_with_deadline` by pinning the query budget to the
    /// floor (1s): the committed DML crosses the deadline in busy-wait,
    /// the handler never ticks (no VDBE loop for a single-statement DML),
    /// and the relabel would surface "timed out" over a committed row.
    #[test]
    fn backstop_does_not_relabel_a_committed_dml() {
        let path = temp_db();
        {
            Connection::open(&path)
                .unwrap()
                .execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);")
                .unwrap();
        }
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");
        let result = crate::connection::with_query_timeout_env("1", || {
            session.execute_streaming("INSERT INTO t (id, v) VALUES (1, 'x')", None, None, false, None, |_| {
                Ok(())
            })
        });
        match result {
            Ok(()) => {}
            Err(ConnectionError::Driver { message, .. }) => panic!(
                "committed DML relabelled as a timeout: {message}"
            ),
            Err(other) => panic!("expected the committed DML to succeed, got {other}"),
        }
        let count: i64 = session
            .with_connection(|c| {
                c.query_row("SELECT count(*) FROM t", [], |r| r.get(0))
                    .map_err(ConnectionError::from)
            })
            .unwrap();
        assert_eq!(count, 1, "the committed DML must run exactly once");
        session.disconnect().unwrap();
        let _ = std::fs::remove_file(&path);
    }

    /// #2026: a read-only stream handle (the MCP path) lets the database
    /// itself reject writes — defence in depth under the SQL-level
    /// read-only gate.
    #[test]
    fn read_only_stream_rejects_writes() {
        let path = temp_db();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);")
                .unwrap();
        }
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite_with_id(&path_str, ConnectionId::new(), false).expect("open");

        let err = session
            .execute_streaming("INSERT INTO t (id, v) VALUES (1, 'x')", None, None, true, None, |_| {
                Ok(())
            })
            .unwrap_err();
        match err {
            ConnectionError::Driver { message, .. } => {
                assert!(
                    message.contains("readonly"),
                    "unexpected message: {message}"
                );
            }
            other => panic!("expected a readonly error, got {other:?}"),
        }
        // The writable handle of the same session still writes.
        session
            .execute_streaming("INSERT INTO t (id, v) VALUES (2, 'y')", None, None, false, None, |_| {
                Ok(())
            })
            .expect("read-write stream still writes");
        let _ = std::fs::remove_file(&path);
    }
}
