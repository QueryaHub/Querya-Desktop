//! SQLite driver via `rusqlite` (bundled libsqlite3).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::query::QueryEvent;
use rusqlite::{Connection, InterruptHandle};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A streaming connection waits this long for the primary handle's writes to
/// finish (and vice versa) before surfacing "database is locked" (#2022).
const STREAM_BUSY_TIMEOUT: Duration = Duration::from_secs(5);
/// Poll granularity of the timeout watcher (#2022 review).
const WATCHER_TICK: Duration = Duration::from_millis(25);

pub struct SqliteSession {
    id: ConnectionId,
    /// On-disk path used to open this session (for diagnostics / UI).
    path: String,
    /// Shared so query streaming can hold the session Arc without the registry lock.
    conn: Arc<Mutex<Option<Connection>>>,
    /// Interrupt handle of the in-flight streaming connection — published so
    /// `disconnect` can stop a long stream instead of waiting it out
    /// (#2022 review). Shared across clone handles.
    stream_ctl: Arc<Mutex<Option<InterruptHandle>>>,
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
            conn: Arc::clone(&self.conn),
            stream_ctl: Arc::clone(&self.stream_ctl),
        }
    }

    pub fn with_connection<T>(
        &self,
        f: impl FnOnce(&Connection) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| ConnectionError::io("sqlite connection lock poisoned"))?;
        let conn = guard
            .as_ref()
            .ok_or_else(|| ConnectionError::Disconnected {
                id: self.id.clone(),
            })?;
        f(conn)
    }

    pub fn list_schemas(&self) -> ConnectionResult<Vec<String>> {
        self.with_connection(super::sqlite_introspect::list_schemas)
    }

    pub fn list_tables(&self) -> ConnectionResult<Vec<super::introspect::SchemaObject>> {
        self.with_connection(super::sqlite_introspect::list_tables)
    }

    pub fn list_columns(
        &self,
        table: &str,
    ) -> ConnectionResult<super::introspect::TableSchema> {
        self.with_connection(|c| super::sqlite_introspect::list_columns(c, table))
    }

    /// Flutter `databaseOverview` for the Overview / Database Info tab.
    pub fn database_overview(
        &self,
    ) -> ConnectionResult<super::sqlite_introspect::SqliteOverview> {
        self.with_connection(|c| {
            super::sqlite_introspect::database_overview(c, &self.path)
        })
    }

    pub fn execute_streaming(
        &self,
        sql: &str,
        limit: Option<usize>,
        emit: impl FnMut(QueryEvent) -> ConnectionResult<()>,
    ) -> ConnectionResult<()> {
        // An in-memory database cannot be reopened — stream on the primary
        // handle and keep the mutex for the run.
        if self.path == ":memory:" {
            return self.with_connection(|c| stream_with_deadline(c, sql, limit, emit));
        }
        // Gate like the siblings: a taken (disconnected) session or a
        // vanished file must error, not silently reopen/recreate the db
        // (#2022 review).
        {
            let guard = self
                .conn
                .lock()
                .map_err(|_| ConnectionError::io("sqlite connection lock poisoned"))?;
            if guard.is_none() {
                return Err(ConnectionError::Disconnected { id: self.id.clone() });
            }
        }
        if !Path::new(&self.path).is_file() {
            return Err(ConnectionError::io(format!(
                "sqlite file vanished: {}",
                self.path
            )));
        }
        // A dedicated streaming handle keeps the primary connection — and
        // with it the UI grid on the same database — responsive while a long
        // stream runs (#2022). Readers do not block readers.
        let stream_conn = Connection::open(&self.path).map_err(ConnectionError::from)?;
        stream_conn
            .busy_timeout(STREAM_BUSY_TIMEOUT)
            .map_err(ConnectionError::from)?;
        // Publish the interrupt handle so `disconnect` can stop this stream.
        {
            let mut ctl = self
                .stream_ctl
                .lock()
                .map_err(|_| ConnectionError::io("sqlite connection lock poisoned"))?;
            *ctl = Some(stream_conn.get_interrupt_handle());
        }
        let result = stream_with_deadline(&stream_conn, sql, limit, emit);
        {
            let mut ctl = self
                .stream_ctl
                .lock()
                .map_err(|_| ConnectionError::io("sqlite connection lock poisoned"))?;
            *ctl = None;
        }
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
        // Stop an in-flight stream first: it runs on its own connection, so
        // closing the primary would not touch it (#2022 review).
        {
            let mut ctl = self
                .stream_ctl
                .lock()
                .map_err(|_| ConnectionError::io("sqlite connection lock poisoned"))?;
            if let Some(handle) = ctl.take() {
                handle.interrupt();
            }
        }
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| ConnectionError::io("sqlite connection lock poisoned"))?;
        if let Some(conn) = guard.take() {
            conn.close().map_err(|(_, e)| ConnectionError::from(e))?;
        }
        Ok(())
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

/// Open a SQLite database file and return a live session.
pub fn open_sqlite(path: impl AsRef<str>) -> ConnectionResult<SqliteSession> {
    open_sqlite_with_id(path, ConnectionId::new())
}

/// Open SQLite with a stable session id (saved profile id).
pub fn open_sqlite_with_id(
    path: impl AsRef<str>,
    id: ConnectionId,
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

    let conn = Connection::open(path)?;
    // Both handles enforce the same lock-wait budget (#2022 review).
    conn.busy_timeout(STREAM_BUSY_TIMEOUT)
        .map_err(ConnectionError::from)?;
    conn.query_row("SELECT 1", [], |_| Ok(()))?;

    Ok(SqliteSession {
        id,
        path: path.to_owned(),
        conn: Arc::new(Mutex::new(Some(conn))),
        stream_ctl: Arc::new(Mutex::new(None)),
    })
}

/// Run a stream, cancelling it through SQLite's interrupt handle when
/// [`super::query_timeout`] elapses (#2022). The watcher thread fires the
/// interrupt once at the deadline; dropping `tx` stops it when the stream
/// finishes first, and the join keeps the thread from leaking.
fn stream_with_deadline(
    c: &Connection,
    sql: &str,
    limit: Option<usize>,
    emit: impl FnMut(QueryEvent) -> ConnectionResult<()>,
) -> ConnectionResult<()> {
    let timeout = super::query_timeout();
    let interrupt = c.get_interrupt_handle();
    let running = Arc::new(AtomicBool::new(true));
    let running_watcher = Arc::clone(&running);
    let fired = Arc::new(AtomicBool::new(false));
    let fired_watcher = Arc::clone(&fired);
    let watcher = std::thread::spawn(move || {
        // Polling watcher (#2022 review): fires at the deadline only while
        // the stream is still running — a latched interrupt would otherwise
        // poison the NEXT statement on this connection.
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            std::thread::sleep(WATCHER_TICK);
            if !running_watcher.load(Ordering::SeqCst) {
                return;
            }
        }
        if running_watcher.load(Ordering::SeqCst) {
            interrupt.interrupt();
            fired_watcher.store(true, Ordering::SeqCst);
        }
    });
    let result = super::sqlite_query::execute_streaming(c, sql, limit, None, emit);
    running.store(false, Ordering::SeqCst);
    let _ = watcher.join();
    match result {
        // rusqlite surfaces the interrupt as a plain "interrupted" — say
        // what actually happened instead.
        Err(ConnectionError::Driver { message, .. })
            if fired.load(Ordering::SeqCst) && message.contains("interrupt") =>
        {
            Err(ConnectionError::driver(
                DriverKind::Sqlite,
                format!(
                    "query timed out after {}s (statement interrupted)",
                    timeout.as_secs()
                ),
            ))
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use crate::connection::manager::{ConnectionConfig, ConnectionManager, ConnectionRegistry};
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
        let session = open_sqlite(&path_str).expect("open");
        assert_eq!(session.driver(), DriverKind::Sqlite);
        assert_eq!(session.path(), path_str);
        session.disconnect().expect("disconnect");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn empty_path_is_invalid_config() {
        match open_sqlite("  ") {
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
            conn.execute_batch(
                "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
            )
            .unwrap();
        }
        let reg = ConnectionRegistry::with_builtin_drivers();
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: path_str,
                id: None,
            })
            .expect("connect");
        let schemas = reg
            .with_sqlite(&id, |s| s.list_schemas())
            .expect("schemas");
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
    /// a recursive CTE counted over millions of rows.
    const HEAVY_CTE: &str = concat!(
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL ",
        "SELECT x + 1 FROM cnt WHERE x < 3000000) ",
        "SELECT count(*) FROM cnt"
    );

    #[test]
    fn streaming_timeout_interrupts_slow_query() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite(&path_str).expect("open");
        // The env knob is read per query — a 1s budget against a multi-second
        // CTE must interrupt through the handle, not hang. The guard keeps
        // the knob from racing the parallel pg/mysql timeout tests.
        let result = crate::connection::with_query_timeout_env("1", || {
            session.execute_streaming(HEAVY_CTE, None, |_| Ok(()))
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

    #[test]
    fn grid_access_during_stream_is_not_blocked_by_the_mutex() {
        let path = temp_db();
        let path_str = path.to_string_lossy().to_string();
        let session = open_sqlite(&path_str).expect("open");

        let (tx, rx) = mpsc::channel();
        let heavy = session.clone_handle();
        let streamer = std::thread::spawn(move || {
            let outcome = heavy.execute_streaming(HEAVY_CTE, None, |_| Ok(()));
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
}
