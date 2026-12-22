use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::mongo::MongoSession;
use super::mysql::MysqlSession;
use super::postgres::PostgresSession;
use super::query::QueryEvent;
use super::redis::RedisSession;
use super::runtime;
use super::sqlite::SqliteSession;
use serde::{Deserialize, Serialize};
use std::any::Any;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Driver-agnostic connect parameters (tagged for IPC).
/// Secrets are not part of this enum — keyring lands with #1847.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "driver", rename_all = "snake_case")]
pub enum ConnectionConfig {
    Sqlite {
        /// Absolute or relative path to a `.db` / `.sqlite` file.
        path: String,
        /// Stable profile id — when set, the live session reuses this id.
        #[serde(default)]
        id: Option<String>,
        /// Open the file read-only (audit C1).
        #[serde(default)]
        read_only: bool,
    },
    Postgres {
        host: String,
        port: u16,
        database: String,
        user: String,
        /// Session-only secret — never written to ProfileStore (keyring: #1878).
        #[serde(default)]
        password: Option<String>,
        #[serde(default)]
        id: Option<String>,
        /// Canonical ssl mode from the profile (#2020); `None` → Prefer.
        #[serde(default)]
        ssl_mode: Option<super::ssl::SslMode>,
    },
    Mysql {
        host: String,
        port: u16,
        database: String,
        user: String,
        #[serde(default)]
        password: Option<String>,
        #[serde(default)]
        id: Option<String>,
        /// Canonical ssl mode from the profile (#2020); `None` → Preferred.
        #[serde(default)]
        ssl_mode: Option<super::ssl::SslMode>,
    },
    Redis {
        host: String,
        port: u16,
        #[serde(default)]
        password: Option<String>,
        #[serde(default)]
        username: Option<String>,
        #[serde(default)]
        db: Option<u8>,
        #[serde(default)]
        id: Option<String>,
        /// Canonical ssl mode from the profile (#2415); `None` → the
        /// driver default (plain).
        #[serde(default)]
        ssl_mode: Option<super::ssl::SslMode>,
    },
    Mongo {
        host: String,
        port: u16,
        database: String,
        #[serde(default)]
        username: Option<String>,
        #[serde(default)]
        password: Option<String>,
        #[serde(default)]
        auth_source: Option<String>,
        #[serde(default)]
        id: Option<String>,
        /// Canonical ssl mode from the profile (#2415); `None` → the
        /// driver default.
        #[serde(default)]
        ssl_mode: Option<super::ssl::SslMode>,
    },
}

impl ConnectionConfig {
    pub fn driver_kind(&self) -> DriverKind {
        match self {
            Self::Sqlite { .. } => DriverKind::Sqlite,
            Self::Postgres { .. } => DriverKind::Postgres,
            Self::Mysql { .. } => DriverKind::Mysql,
            Self::Redis { .. } => DriverKind::Redis,
            Self::Mongo { .. } => DriverKind::Mongo,
        }
    }
}

/// Live session handle — drivers implement this behind the registry.
pub trait ConnectionSession: Send + Sync {
    fn id(&self) -> &ConnectionId;
    fn driver(&self) -> DriverKind;
    /// Close the underlying driver connection (interior mutability OK).
    fn disconnect(&self) -> ConnectionResult<()>;
    /// Downcast hook for driver-specific APIs (introspection, query).
    fn as_any(&self) -> &dyn Any;
}

/// Opens and tracks live DB sessions.
pub trait ConnectionManager: Send + Sync {
    fn connect(&self, config: ConnectionConfig) -> ConnectionResult<ConnectionId>;
    fn disconnect(&self, id: &ConnectionId) -> ConnectionResult<()>;
    fn is_connected(&self, id: &ConnectionId) -> bool;
    fn driver_of(&self, id: &ConnectionId) -> Option<DriverKind>;
}

type SessionArc = Arc<dyn ConnectionSession>;

/// In-memory registry used by Tauri commands.
pub struct ConnectionRegistry {
    sessions: Mutex<HashMap<ConnectionId, SessionArc>>,
    /// #2281 R7: the object tree is the hottest IPC path — one provider per
    /// connection instead of a fresh clone_handle + Arc per call. Evicted on
    /// disconnect; connect() rejects an existing id, so an entry can never
    /// outlive its session.
    object_trees: Mutex<HashMap<ConnectionId, Arc<dyn super::object_tree::ObjectTreeProvider>>>,
    /// #2396: the driver-session runtime — the tree source for extension
    /// driver connections (they have no registry session; the runtime's
    /// `is_alive` is their liveness). Attached once at setup; a set-once
    /// value needs no Mutex's `Option` dance (#2708).
    driver_runtime: std::sync::OnceLock<Arc<crate::extensions::DriverSessionManager>>,
    /// #2036: the per-connection cancel flag of the running UI query
    /// stream — `db_cancel_query` sets it, the driver streamers observe it
    /// (pg cancel key / mysql KILL QUERY / sqlite interrupt).
    cancels: Mutex<HashMap<ConnectionId, Arc<AtomicBool>>>,
    /// #2472: always present — `with_opener` is the ONLY constructor, so
    /// the old `Option` carried a dead `None` branch in `connect()`.
    opener: Arc<dyn Fn(ConnectionConfig) -> ConnectionResult<SessionArc> + Send + Sync>,
}

impl Default for ConnectionRegistry {
    fn default() -> Self {
        Self::with_builtin_drivers()
    }
}

impl ConnectionRegistry {
    pub fn new() -> Self {
        Self::with_builtin_drivers()
    }

    /// Registry with SQLite + Postgres + MySQL + Redis + Mongo openers.
    pub fn with_builtin_drivers() -> Self {
        Self::with_opener(|config| match config {
            ConnectionConfig::Sqlite {
                path,
                id,
                read_only,
            } => {
                let session = match id {
                    Some(id) if !id.trim().is_empty() => {
                        super::sqlite::open_sqlite_with_id(path, ConnectionId::from(id), read_only)
                    }
                    _ => super::sqlite::open_sqlite_with_id(path, ConnectionId::new(), read_only),
                }?;
                Ok(Arc::new(session) as SessionArc)
            }
            ConnectionConfig::Postgres {
                host,
                port,
                database,
                user,
                password,
                id,
                ssl_mode,
            } => {
                let session =
                    super::postgres::open_postgres(super::postgres::PostgresConnectParams {
                        host,
                        port,
                        database,
                        user,
                        password,
                        id: id.filter(|s| !s.trim().is_empty()).map(ConnectionId::from),
                        ssl_mode,
                    })?;
                Ok(Arc::new(session) as SessionArc)
            }
            ConnectionConfig::Mysql {
                host,
                port,
                database,
                user,
                password,
                id,
                ssl_mode,
            } => {
                let session = super::mysql::open_mysql(super::mysql::MysqlConnectParams {
                    host,
                    port,
                    database,
                    user,
                    password,
                    id: id.filter(|s| !s.trim().is_empty()).map(ConnectionId::from),
                    ssl_mode,
                })?;
                Ok(Arc::new(session) as SessionArc)
            }
            ConnectionConfig::Redis {
                host,
                port,
                password,
                username,
                db,
                id,
                ssl_mode,
            } => {
                let session = super::redis::open_redis(super::redis::RedisConnectParams {
                    host,
                    port,
                    password,
                    username,
                    db,
                    id: id.filter(|s| !s.trim().is_empty()).map(ConnectionId::from),
                    ssl_mode,
                })?;
                Ok(Arc::new(session) as SessionArc)
            }
            ConnectionConfig::Mongo {
                host,
                port,
                database,
                username,
                password,
                auth_source,
                id,
                ssl_mode,
            } => {
                let session = super::mongo::open_mongo(super::mongo::MongoConnectParams {
                    host,
                    port,
                    database,
                    username,
                    password,
                    auth_source,
                    id: id.filter(|s| !s.trim().is_empty()).map(ConnectionId::from),
                    ssl_mode,
                })?;
                Ok(Arc::new(session) as SessionArc)
            }
        })
    }

    pub fn with_opener<F>(opener: F) -> Self
    where
        F: Fn(ConnectionConfig) -> ConnectionResult<SessionArc> + Send + Sync + 'static,
    {
        Self {
            sessions: Mutex::new(HashMap::new()),
            object_trees: Mutex::new(HashMap::new()),
            driver_runtime: std::sync::OnceLock::new(),
            cancels: Mutex::new(HashMap::new()),
            opener: Arc::new(opener),
        }
    }

    fn lock(
        &self,
    ) -> ConnectionResult<std::sync::MutexGuard<'_, HashMap<ConnectionId, SessionArc>>> {
        self.sessions
            .lock()
            .map_err(|_| ConnectionError::io("connection registry lock poisoned"))
    }

    /// #2036: registers the running UI stream's cancel flag — the command
    /// creates it before [`execute_query`](Self::execute_query) and clears
    /// it after. One stream per connection: a second registration replaces
    /// the first (the workspace and a table preview share the connection).
    pub fn register_cancel(&self, id: &ConnectionId) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.cancels.lock() {
            guard.insert(id.clone(), Arc::clone(&flag));
        }
        flag
    }

    /// #2036: `db_cancel_query` — sets the registered flag; `false` when no
    /// stream is running for the connection.
    pub fn request_cancel(&self, id: &ConnectionId) -> bool {
        self.cancels
            .lock()
            .ok()
            .and_then(|guard| guard.get(id).map(Arc::clone))
            .is_some_and(|flag| {
                flag.store(true, Ordering::SeqCst);
                true
            })
    }

    /// #2036: unregisters the flag when the stream finished.
    pub fn clear_cancel(&self, id: &ConnectionId, flag: &Arc<AtomicBool>) {
        if let Ok(mut guard) = self.cancels.lock() {
            // Review round: only remove the map entry while it still holds
            // THIS stream's flag — a replacement registration (a second
            // stream on the same connection) must not be dropped by the
            // older stream's teardown.
            if guard.get(id).is_some_and(|held| Arc::ptr_eq(held, flag)) {
                guard.remove(id);
            }
        }
    }

    /// #2396: attach the driver-session runtime — the tree source for
    /// extension driver connections (setup wires this once, after both
    /// the registry and the runtime exist).
    pub fn attach_driver_runtime(&self, runtime: Arc<crate::extensions::DriverSessionManager>) {
        // Setup attaches once (lib.rs); a second attach keeps the first —
        // the wiring has no re-attach caller today (#2708 #8).
        let _ = self.driver_runtime.set(runtime);
    }

    /// #2807: the manifest family axis of a driver (#2485's precedent) —
    /// the extension contribution's `family` from the registry scan, or
    /// `None` for the built-ins and for drivers that name no family (the
    /// driver id IS their own axis). The guards read this so an id
    /// differing from its family ("tidb" → "mysql") parses as its family.
    pub fn family_of(&self, driver: &DriverKind) -> Option<String> {
        let DriverKind::Extension(driver_id) = driver else {
            return None;
        };
        self.driver_runtime
            .get()
            .and_then(|runtime| runtime.family_of_driver(driver_id))
    }

    /// #2396: the driver-session tree for a driver connection — `None`
    /// when the id is not a live driver connection (the registry then
    /// falls through to the session path). Liveness validates at insert,
    /// mirroring the session path's ptr_eq check: a session evicted
    /// between here and the insert orphans nothing, and the dead eviction
    /// (`evict_dead_driver_tree`) drops the entry when the session dies
    /// later.
    fn driver_tree(
        &self,
        id: &ConnectionId,
    ) -> ConnectionResult<Option<Arc<dyn super::object_tree::ObjectTreeProvider>>> {
        let Some(runtime) = self.driver_runtime.get() else {
            return Ok(None);
        };
        let runtime = runtime.clone();
        if !runtime.is_alive(id.as_str()) {
            return Ok(None);
        }
        // The session died between the is_alive check and here (the
        // race the #2281 ptr_eq check guards): name the CONNECTION in
        // the error instead of an empty driver id.
        let driver_id = runtime
            .driver_of(id.as_str())
            .unwrap_or_else(|| id.to_string());
        let tree: Arc<dyn super::object_tree::ObjectTreeProvider> =
            Arc::new(super::driver_object_tree::DriverObjectTree::new(
                Arc::clone(&runtime),
                id.clone(),
                driver_id,
            ));
        // #2281 review parity: validate liveness at insert.
        if runtime.is_alive(id.as_str()) {
            self.tree_lock()?.insert(id.clone(), Arc::clone(&tree));
        }
        Ok(Some(tree))
    }

    /// #2396: drop the cached tree of a connection — `disconnect()`
    /// evicts built-in trees inline (they ARE registry sessions); a driver
    /// connection's session lives in the driver-session runtime instead, so
    /// the `ext_driver_stop` command evicts here. The lazy path
    /// (`evict_dead_driver_tree`) stays for the dead-session case (#2375),
    /// where no command runs between the session's death and the next tree
    /// call.
    pub fn evict_object_tree(&self, id: &ConnectionId) {
        if let Ok(mut trees) = self.tree_lock() {
            trees.remove(id);
        }
    }

    /// #2396: a dead driver session invalidates its cached tree — the
    /// dispatch evicted the session (#2375), so the next open rebuilds
    /// (after the UI's ensure_connected reconnects). Builtin ids are
    /// untouched: their trees live and die with their registry sessions.
    fn evict_dead_driver_tree(
        &self,
        id: &ConnectionId,
        tree: &Arc<dyn super::object_tree::ObjectTreeProvider>,
    ) {
        let Some(runtime) = self.driver_runtime.get() else {
            return;
        };
        // A builtin id keeps its session — its tree stays cached.
        if self.lock().map(|m| m.contains_key(id)).unwrap_or(false) {
            return;
        }
        if runtime.is_alive(id.as_str()) {
            return;
        }
        let is_cached = self
            .tree_lock()
            .ok()
            .map(|trees| {
                trees
                    .get(id)
                    .map(|cached| Arc::ptr_eq(cached, tree))
                    .unwrap_or(false)
            })
            .unwrap_or(false);
        if is_cached {
            if let Ok(mut trees) = self.tree_lock() {
                trees.remove(id);
            }
        }
    }

    fn tree_lock(
        &self,
    ) -> ConnectionResult<
        std::sync::MutexGuard<
            '_,
            HashMap<ConnectionId, Arc<dyn super::object_tree::ObjectTreeProvider>>,
        >,
    > {
        self.object_trees
            .lock()
            .map_err(|_| ConnectionError::io("object tree cache lock poisoned"))
    }

    /// Clone a session Arc under a brief map lock.
    fn session_arc(&self, id: &ConnectionId) -> ConnectionResult<SessionArc> {
        let map = self.lock()?;
        map.get(id)
            .cloned()
            .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })
    }

    /// The ONE checkout path — five copy-paste `downcast_ref` blocks (#2708):
    /// session_arc + downcast + `UnsupportedDriver`, differing only in the
    /// target type. The per-driver `with_*` wrappers below are thin tags.
    fn with_session<T, R>(
        &self,
        id: &ConnectionId,
        f: impl FnOnce(&T) -> ConnectionResult<R>,
    ) -> ConnectionResult<R>
    where
        T: Any,
    {
        let session = self.session_arc(id)?;
        let typed =
            session
                .as_any()
                .downcast_ref::<T>()
                .ok_or(ConnectionError::UnsupportedDriver {
                    driver: session.driver(),
                })?;
        f(typed)
    }

    /// Run a closure against a live [`SqliteSession`] **outside** the registry map lock.
    pub fn with_sqlite<T>(
        &self,
        id: &ConnectionId,
        f: impl FnOnce(&SqliteSession) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        self.with_session(id, f)
    }

    /// Stream a query through the SQLite session API (commands stay thin).
    /// `read_only` opens the stream handle without write access (#2026).
    /// `timeout_secs` (#2039): the preference's statement budget.
    #[allow(clippy::too_many_arguments)] // #2036: cancel joined limit/timeout/read_only
    pub fn execute_sqlite_query(
        &self,
        id: &ConnectionId,
        sql: &str,
        limit: Option<usize>,
        timeout_secs: Option<u64>,
        read_only: bool,
        // #2036: the stream's cancel flag — the progress handler
        // interrupts the VM when it is set.
        cancel: Option<Arc<AtomicBool>>,
        emit: impl FnMut(QueryEvent) -> ConnectionResult<()>,
    ) -> ConnectionResult<()> {
        self.with_sqlite(id, |s| {
            s.execute_streaming(sql, limit, timeout_secs, read_only, cancel, emit)
        })
    }

    pub fn with_postgres<T>(
        &self,
        id: &ConnectionId,
        f: impl FnOnce(&PostgresSession) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        self.with_session(id, f)
    }

    pub fn with_mysql<T>(
        &self,
        id: &ConnectionId,
        f: impl FnOnce(&MysqlSession) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        self.with_session(id, f)
    }

    pub fn with_redis<T>(
        &self,
        id: &ConnectionId,
        f: impl FnOnce(&RedisSession) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        self.with_session(id, f)
    }

    pub fn with_mongo<T>(
        &self,
        id: &ConnectionId,
        f: impl FnOnce(&MongoSession) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        self.with_session(id, f)
    }

    /// #2109: the database a data-path call for this object id runs in —
    /// PG tree ids are db-scoped (`Some`), flat sqlite/mysql ids and
    /// unparseable ids resolve `None` → the connection's main pool. The
    /// id's own driver segment routes; the connection's driver confirms —
    /// a flat id on a PG connection (or vice versa) is a caller mistake
    /// and `None` keeps the legacy path.
    pub fn database_for_object(
        &self,
        id: &ConnectionId,
        object_id: &str,
    ) -> ConnectionResult<Option<String>> {
        if self.driver_of(id) != Some(DriverKind::Postgres) {
            return Ok(None);
        }
        Ok(super::object_tree::parse_object_id(object_id)
            .ok()
            .and_then(|parsed| parsed.database().map(str::to_owned)))
    }

    /// Driver-aware query stream (SQLite + Postgres + MySQL).
    ///
    /// `confirmed` must be true for DROP / TRUNCATE / unconditional DELETE|UPDATE
    /// (see `sql_guard::assert_statements_allowed`, #2077); otherwise returns
    /// [`ConnectionError::NeedsConfirmation`]. `read_only` opens the SQLite
    /// stream handle without write access — MCP passes true (#2026).
    ///
    /// `database` (#2109) is the object id's database segment for PG:
    /// `Some` routes the stream through `pool_for` (sibling pool for a
    /// non-default database), `None` — and every sqlite/mysql call — runs
    /// on the main pool.
    ///
    /// The DB-level gate is **SQLite-only**: pg/mysql run on pooled sessions
    /// the UI also writes through, so a per-query read-only transaction is
    /// not worth its weight there — `assert_read_only` above stays the only
    /// gate for those drivers. Callers must not assume uniform enforcement.
    #[allow(clippy::too_many_arguments)]
    pub fn execute_query(
        &self,
        id: &ConnectionId,
        sql: &str,
        limit: Option<usize>,
        // #2039: the per-driver statement budget from the frontend
        // preference — `Some(secs)`, `Some(0)` = "No limit", `None` =
        // the global default (`super::query_timeout`, #2022).
        timeout_secs: Option<u64>,
        confirmed: bool,
        read_only: bool,
        database: Option<&str>,
        // #2036: the running stream's cancel flag — `None` for callers
        // without a cancel control (MCP). The driver streamers observe it.
        cancel: Option<Arc<AtomicBool>>,
        // #2267: the pg/mysql branches hand the stream to the querya
        // runtime, whose future must be Send + 'static — the bound rides
        // through here. The sqlite branch stays plain sync.
        emit: impl FnMut(QueryEvent) -> ConnectionResult<()> + Send + 'static,
    ) -> ConnectionResult<()> {
        let driver = self
            .driver_of(id)
            .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;
        if matches!(driver, DriverKind::Redis | DriverKind::Mongo) {
            return Err(ConnectionError::UnsupportedDriver { driver });
        }
        // The clone feeds the match below (DriverKind lost Copy with the
        // Extension(String) variant, #2375). #2077: the relaxed
        // statements gate — the editor's script mode may hand a whole
        // scope; single-statement text behaves exactly as before.
        // #2807: the manifest family axis rides the gate — the
        // contribution's `family` when the catalog names one.
        let family = self.family_of(&driver);
        super::sql_guard::assert_statements_allowed(
            sql,
            driver.clone(),
            family.as_deref(),
            confirmed,
        )?;
        match driver {
            DriverKind::Sqlite => {
                self.execute_sqlite_query(id, sql, limit, timeout_secs, read_only, cancel, emit)
            }
            // Server drivers: `read_only` is intentionally not plumbed —
            // pooled sessions are shared with UI writes, so the SQL-level
            // assert_read_only above is the only gate (#2026 review).
            DriverKind::Postgres => self.with_postgres(id, |s| match database {
                // #2109: a db-scoped object id runs the stream on that
                // database's pool — `pool_for` hands back the main pool
                // when it IS the connected database.
                Some(db) => s.execute_streaming_in(db, sql, limit, timeout_secs, cancel, emit),
                None => s.execute_streaming(sql, limit, timeout_secs, cancel, emit),
            }),
            // MySQL ids stay flat — `database` is ignored.
            DriverKind::Mysql => self.with_mysql(id, |s| {
                s.execute_streaming(sql, limit, timeout_secs, cancel, emit)
            }),
            // #2634: the driver-session lane — `db.query` over the wire,
            // the QueryResult mapped onto the same QueryEvent stream the
            // built-in streamers emit.
            DriverKind::Extension(_) => {
                self.execute_driver_query(id, &driver, sql, limit, timeout_secs, cancel.as_ref(), emit)
            }
            // Exhaustiveness floor: Redis/Mongo carry no SQL lane.
            DriverKind::Redis | DriverKind::Mongo => {
                Err(ConnectionError::UnsupportedDriver { driver })
            }
        }
    }

    /// #2634: the driver-session query lane — `db.query` on the wire, its
    /// `QueryResult` mapped onto the same [`QueryEvent`] stream the
    /// built-in streamers emit (#2043: rows ride as one serialized array,
    /// one batch, offset 0).
    ///
    /// #2039/#2022 timeout parity: `Some(0)` = "No limit", `None` = the
    /// global default — the budget is enforced host-side (the wire has no
    /// timeout knob; the server-side query finishes on its own).
    /// #2036 cancel parity: the host generates the queryId and a watcher
    /// thread fires `db.cancelQuery` (KILL QUERY) while the call blocks —
    /// the killed query answers the driver's error path, which the
    /// frontend renders as "Cancelled" like pg 57014 / mysql 1317.
    ///
    /// shortcut: `read_only` and `database` do not reach the wire — the
    /// driver's safe mode and the session's own database gate them.
    #[allow(clippy::too_many_arguments)] // #2634: timeout + cancel joined the db.query plumbing
    fn execute_driver_query(
        &self,
        id: &ConnectionId,
        driver: &DriverKind,
        sql: &str,
        limit: Option<usize>,
        timeout_secs: Option<u64>,
        cancel: Option<&Arc<AtomicBool>>,
        mut emit: impl FnMut(QueryEvent) -> ConnectionResult<()> + Send + 'static,
    ) -> ConnectionResult<()> {
        let Some(runtime) = self.driver_runtime.get().cloned() else {
            return Err(ConnectionError::NotFound { id: id.clone() });
        };
        // The error mapping stays outside the future (the #2706 shape):
        // wire errors name the serving driver, pinned before the call.
        let error_driver = driver.clone();
        let connection_id = id.as_str().to_owned();
        let sql = sql.to_owned();
        let budget = match timeout_secs {
            Some(0) => None,
            Some(secs) => Some(std::time::Duration::from_secs(secs)),
            None => Some(super::query_timeout()),
        };
        let wire = crate::extensions::driver_session::wire_connection_id(&connection_id);
        // The wire validates queryId as [a-zA-Z0-9_.-] — numeric wire id +
        // nanos keeps it valid and unique per call.
        let query_id = format!(
            "querya-{wire}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        // #2036: the watcher polls the UI cancel flag while the call
        // blocks; `done` stops it once the query answered.
        let timeout_query_id = query_id.clone();
        let done = Arc::new(AtomicBool::new(false));
        if let Some(cancel) = cancel {
            let cancel = Arc::clone(cancel);
            let runtime = Arc::clone(&runtime);
            let connection_id = connection_id.clone();
            let done = Arc::clone(&done);
            let watch_query_id = query_id.clone();
            let _ = std::thread::Builder::new()
                .name("driver-cancel".to_owned())
                .spawn(move || {
                    while !cancel.load(Ordering::SeqCst) && !done.load(Ordering::SeqCst) {
                        std::thread::sleep(std::time::Duration::from_millis(200));
                    }
                    if cancel.load(Ordering::SeqCst) && !done.load(Ordering::SeqCst) {
                        runtime::block_on(async move {
                            let _ = runtime
                                .call(
                                    connection_id.as_str(),
                                    "db.cancelQuery",
                                    serde_json::json!({
                                        "connectionId": wire,
                                        "queryId": watch_query_id,
                                    }),
                                )
                                .await;
                        });
                    }
                });
        }
        let result = runtime::block_on_handed_off(async move {
            let fut = runtime.call(
                connection_id.as_str(),
                "db.query",
                serde_json::json!({
                    "connectionId": wire,
                    "sql": sql,
                    "limit": limit,
                    "queryId": query_id,
                }),
            );
            // #2634 review: the kill is best-effort with its OWN short
            // deadline — its latency never exceeds the timeout it reports —
            // and its failure folds into the returned message so the
            // orphaning path stays diagnosable.
            let kill = || async {
                tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    runtime.call(
                        connection_id.as_str(),
                        "db.cancelQuery",
                        serde_json::json!({
                            "connectionId": wire,
                            "queryId": timeout_query_id,
                        }),
                    ),
                )
                .await
            };
            // Both kill-failure modes reach the returned message: a wire
            // failure names the cause, the cleanup deadline names itself —
            // a clean timeout stays clean.
            let kill_note = || async {
                match kill().await {
                    Ok(Ok(_)) => None,
                    Ok(Err(wire)) => Some(format!(" (cancelQuery failed: {wire})")),
                    Err(_cleanup) => Some(" (cancelQuery timed out after 5s)".to_owned()),
                }
            };
            match budget {
                Some(budget) => match tokio::time::timeout(budget, fut).await {
                    // The inner RPC timeout also lands here as an Err —
                    // any error exit kills the server-side query: KILL
                    // QUERY on a finished id is a no-op, on a running one
                    // it ends the orphan.
                    Ok(result) => match result {
                        Ok(value) => Ok(value),
                        Err(wire) => Err(wire + &kill_note().await.unwrap_or_default()),
                    },
                    Err(_elapsed) => {
                        // The dropped future would leave the server-side
                        // query running — KILL QUERY it instead of orphaning.
                        let mut message = format!("query timed out after {}s", budget.as_secs());
                        message += &kill_note().await.unwrap_or_default();
                        Err(message)
                    }
                },
                None => fut.await,
            }
        });
        done.store(true, Ordering::SeqCst);
        let result = result.map_err(|message| ConnectionError::driver(error_driver, message))?;
        let names: Vec<String> = result["columns"]
            .as_array()
            .map(|columns| {
                columns
                    .iter()
                    .map(|column| {
                        column["name"].as_str().unwrap_or_default().to_owned()
                    })
                    .collect()
            })
            .unwrap_or_default();
        emit(QueryEvent::Columns { names })?;
        let rows = result
            .get("rows")
            .filter(|rows| rows.is_array())
            .cloned()
            .unwrap_or(serde_json::Value::Array(Vec::new()));
        let row_count = rows.as_array().map_or(0, Vec::len) as u64;
        let raw = serde_json::to_string(&rows)
            .map_err(|e| ConnectionError::io(e.to_string()))?;
        emit(QueryEvent::Rows {
            rows: serde_json::value::RawValue::from_string(raw)
                .map_err(|e| ConnectionError::io(e.to_string()))?,
            offset: 0,
        })?;
        emit(QueryEvent::Done {
            row_count,
            // The wire flag is authoritative when present; a driver that
            // omits it with a host limit set still reads as truncated once
            // the row count reached the cap — the permissive branch
            // requires an affirmative signal.
            truncated: result
                .get("isTruncated")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or_else(|| limit.is_some_and(|l| row_count >= l as u64)),
            affected_rows: None,
            elapsed_ms: result
                .get("statistics")
                .and_then(|stats| stats.get("elapsedMs"))
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0),
        })?;
        Ok(())
    }

    /// Postgres function / sequence / index / trigger / type detail (or schema listing).
    pub fn postgres_object_detail(
        &self,
        id: &ConnectionId,
        object_id: &str,
    ) -> ConnectionResult<super::postgres_object_detail::PostgresObjectDetail> {
        self.with_postgres(id, |s| {
            super::postgres_object_detail::fetch_detail(s, object_id)
        })
    }

    /// MySQL function / procedure detail (#2109 — Flutter MysqlRoutineView
    /// parity).
    pub fn mysql_object_detail(
        &self,
        id: &ConnectionId,
        object_id: &str,
    ) -> ConnectionResult<super::mysql_object_detail::MysqlObjectDetail> {
        self.with_mysql(id, |s| {
            super::mysql_object_detail::fetch_detail(s, object_id)
        })
    }

    /// Postgres overview stats (#2109 — Flutter PostgresStatsView parity).
    pub fn postgres_overview(
        &self,
        id: &ConnectionId,
    ) -> ConnectionResult<super::postgres_stats::PostgresOverview> {
        self.with_postgres(id, super::postgres_stats::fetch_overview)
    }

    /// MySQL overview stats (#2109 — Flutter MysqlStatsView parity).
    pub fn mysql_overview(
        &self,
        id: &ConnectionId,
    ) -> ConnectionResult<super::mysql_stats::MySqlOverview> {
        self.with_mysql(id, super::mysql_stats::fetch_overview)
    }

    /// Driver-agnostic object tree for a live connection (SQLite first).
    pub fn object_tree(
        &self,
        id: &ConnectionId,
    ) -> ConnectionResult<Arc<dyn super::object_tree::ObjectTreeProvider>> {
        // #2281 R7: cached per connection — a repeat tree load (the grid
        // refresh path) allocates nothing.
        if let Some(tree) = self.tree_lock()?.get(id) {
            return Ok(Arc::clone(tree));
        }
        // #2396: an extension-driver connection — the driver-session
        // runtime IS the tree source (#2375 surface tail); no registry
        // session exists for it, so the session path cannot serve.
        if let Some(tree) = self.driver_tree(id)? {
            return Ok(tree);
        }
        let session = self.session_arc(id)?;
        let tree: ConnectionResult<Arc<dyn super::object_tree::ObjectTreeProvider>> =
            match session.driver() {
                // Extension drivers have no object-tree provider yet — the
                // tree wiring for driver connections is a filed follow-up
                // (#2375 surface tail).
                DriverKind::Sqlite => {
                    let sqlite = session.as_any().downcast_ref::<SqliteSession>().ok_or(
                        ConnectionError::UnsupportedDriver {
                            driver: DriverKind::Sqlite,
                        },
                    )?;
                    Ok(Arc::new(super::sqlite_object_tree::SqliteObjectTree::new(
                        sqlite.clone_handle(),
                    )))
                }
                DriverKind::Postgres => {
                    let pg = session.as_any().downcast_ref::<PostgresSession>().ok_or(
                        ConnectionError::UnsupportedDriver {
                            driver: DriverKind::Postgres,
                        },
                    )?;
                    Ok(Arc::new(
                        super::postgres_object_tree::PostgresObjectTree::new(pg.clone_handle()),
                    ))
                }
                DriverKind::Mysql => {
                    let mysql = session.as_any().downcast_ref::<MysqlSession>().ok_or(
                        ConnectionError::UnsupportedDriver {
                            driver: DriverKind::Mysql,
                        },
                    )?;
                    Ok(Arc::new(super::mysql_object_tree::MysqlObjectTree::new(
                        mysql.clone_handle(),
                    )))
                }
                DriverKind::Redis => {
                    let redis = session.as_any().downcast_ref::<RedisSession>().ok_or(
                        ConnectionError::UnsupportedDriver {
                            driver: DriverKind::Redis,
                        },
                    )?;
                    Ok(Arc::new(super::redis_object_tree::RedisObjectTree::new(
                        redis.clone_handle(),
                    )))
                }
                DriverKind::Mongo => {
                    let mongo = session.as_any().downcast_ref::<MongoSession>().ok_or(
                        ConnectionError::UnsupportedDriver {
                            driver: DriverKind::Mongo,
                        },
                    )?;
                    Ok(Arc::new(super::mongo_object_tree::MongoObjectTree::new(
                        mongo.clone_handle(),
                    )))
                }
                // Extension drivers have no object-tree provider yet — the
                // tree wiring for driver connections is a filed follow-up
                // (#2375 surface tail).
                DriverKind::Extension(id) => Err(ConnectionError::UnsupportedDriver {
                    driver: DriverKind::Extension(id),
                }),
            };
        let tree = tree?;
        // #2281 review: validate liveness at insert — disconnect() may
        // have run between the cache miss and here, which would orphan
        // the entry under a dead session. Identity, not presence: a
        // disconnect+reconnect-same-id window would otherwise validate
        // against the NEW session while the tree was built from the old
        // one. Sessions→trees lock order matches disconnect() (map
        // first, then trees), so no inversion.
        {
            let sessions = self.lock()?;
            let live = sessions.get(id).is_some_and(|s| Arc::ptr_eq(s, &session));
            if live {
                self.tree_lock()?.insert(id.clone(), Arc::clone(&tree));
            }
        }
        Ok(tree)
    }

    /// Live sessions currently open in the registry (id + driver).
    pub fn list_sessions(&self) -> ConnectionResult<Vec<(ConnectionId, DriverKind)>> {
        let guard = self.lock()?;
        Ok(guard
            .iter()
            .map(|(id, session)| (id.clone(), session.driver()))
            .collect())
    }

    pub fn list_children(
        &self,
        id: &ConnectionId,
        parent_id: Option<&str>,
    ) -> ConnectionResult<Vec<super::object_tree::SqlObjectNode>> {
        let tree = self.object_tree(id)?;
        tree.list_children(parent_id).inspect_err(|_| {
            // #2396: a dead driver session drops its cached tree — the
            // next call rebuilds after the UI's reconnect.
            self.evict_dead_driver_tree(id, &tree);
        })
    }

    pub fn describe_object(
        &self,
        id: &ConnectionId,
        object_id: &str,
    ) -> ConnectionResult<super::introspect::TableSchema> {
        let tree = self.object_tree(id)?;
        tree.describe(object_id).inspect_err(|_| {
            self.evict_dead_driver_tree(id, &tree);
        })
    }

    /// #2087: resolve a table's schema by NAME — the SQL workspace stages
    /// query results against their target table without a tree selection.
    /// The tree's own describe, keyed by (schema, table): the object id is
    /// synthesized in the tree's format.
    pub fn grid_schema(
        &self,
        id: &ConnectionId,
        schema: Option<&str>,
        table: &str,
    ) -> ConnectionResult<super::introspect::TableSchema> {
        let driver = self
            .driver_of(id)
            .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;
        match driver {
            // SQLite introspection reads by table name alone, and the DML
            // generator DROPS the schema for sqlite (`quote_qualified_table`)
            // — `SELECT * FROM s.users` can only write back to `main.users`.
            // A named non-main schema fails loudly here so Save stays
            // disabled instead of gating on a table the apply never writes
            // (security review: parser/validator differential).
            DriverKind::Sqlite => match schema {
                None | Some("main") => self.with_sqlite(id, |s| s.list_columns(table)),
                Some(other) => Err(ConnectionError::invalid_config(format!(
                    "sqlite grid schema {other:?} — sqlite staging writes to main only"
                ))),
            },
            DriverKind::Postgres => {
                // A bare table resolves through the session's search_path —
                // ask the server which schema that lands on instead of
                // assuming `public`, so the describe keys on the same schema
                // the user's unqualified query resolves against (#2087
                // security review: parser/validator differential).
                let schema = match schema {
                    Some(s) => s.to_owned(),
                    None => self.with_postgres(id, |s| {
                        // The hand-off future owns the session handle
                        // (#2267 pattern).
                        let session = s.clone_handle();
                        runtime::block_on_handed_off(async move {
                            let pool = session.with_pool(|pool| Ok(pool.clone()))?;
                            sqlx::query_scalar::<_, String>("SELECT current_schema()")
                                .fetch_one(&pool)
                                .await
                                .map_err(|e| ConnectionError::io(e.to_string()))
                        })
                    })?,
                };
                let oid = super::object_tree::relation_id(
                    DriverKind::Postgres,
                    None,
                    super::object_tree::SqlObjectKind::Table,
                    &schema,
                    table,
                );
                self.describe_object(id, &oid)
            }
            DriverKind::Mysql => {
                // MySQL schemas ARE databases — default to the session's.
                let schema = match schema {
                    Some(s) => s.to_owned(),
                    None => self.with_mysql(id, |s| Ok(s.database().to_owned()))?,
                };
                let oid = super::object_tree::relation_id(
                    DriverKind::Mysql,
                    None,
                    super::object_tree::SqlObjectKind::Table,
                    &schema,
                    table,
                );
                self.describe_object(id, &oid)
            }
            // Exhaustiveness floor: Redis/Mongo carry no SQL schema; an
            // extension id resolves through the driver runtime (#2634) and
            // lands here. #2807 decided — stays honest: grid_schema feeds
            // the staging DML generator, and the staging apply/preview
            // lanes are the built-in dialects only (staging/ipc.rs).
            DriverKind::Redis | DriverKind::Mongo | DriverKind::Extension(_) => {
                Err(ConnectionError::UnsupportedDriver { driver })
            }
        }
    }

    /// #2100: the QuickSwitcher's row-count batch — one IPC instead of a
    /// COUNT round trip per row. Redis/Mongo/extension connections expose
    /// no SQL tree and answer empty (the switcher shows no counts there).
    pub fn table_row_counts(
        &self,
        id: &ConnectionId,
    ) -> ConnectionResult<Vec<super::introspect::RelationRowCount>> {
        let driver = self
            .driver_of(id)
            .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;
        match driver {
            DriverKind::Sqlite => self.with_sqlite(id, |s| {
                s.with_connection(|c| super::row_counts::sqlite_counts(c))
            }),
            DriverKind::Postgres => self.with_postgres(id, super::row_counts::postgres_counts),
            DriverKind::Mysql => self.with_mysql(id, super::row_counts::mysql_counts),
            DriverKind::Redis | DriverKind::Mongo | DriverKind::Extension(_) => Ok(vec![]),
        }
    }

    /// Table/view DDL text per driver (#2104): sqlite's stored
    /// `sqlite_master.sql`, mysql's `SHOW CREATE`, postgres viewdef /
    /// assembled CREATE TABLE. Extension drivers ride `db.getObjectDDL`
    /// (#2807).
    pub fn object_ddl(&self, id: &ConnectionId, object_id: &str) -> ConnectionResult<String> {
        let driver = self
            .driver_of(id)
            .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;
        match driver {
            DriverKind::Sqlite => self.with_sqlite(id, |s| {
                s.with_connection(|c| super::object_ddl::sqlite_object_ddl(c, object_id))
            }),
            DriverKind::Postgres => {
                self.with_postgres(id, |s| super::object_ddl::postgres_object_ddl(s, object_id))
            }
            DriverKind::Mysql => {
                self.with_mysql(id, |s| super::object_ddl::mysql_object_ddl(s, object_id))
            }
            // #2807: the extension DDL lane — `db.getObjectDDL` over the
            // wire (the clickhouse driver serves it; RECOMMENDED-method
            // contract — a driver without it answers an Rpc error).
            DriverKind::Extension(_) => self.object_ddl_extension(id, &driver, object_id),
            // Floor for the non-SQL drivers: Redis/Mongo have registry
            // sessions and land here.
            other => Err(ConnectionError::UnsupportedDriver { driver: other }),
        }
    }

    /// #2807: the extension DDL lane — `db.getObjectDDL` on the wire. The
    /// object id IS the driver's own tree node id (#2396 passes ids
    /// through), so it rides as `nodeId`; `nodeType` is the id's first
    /// segment — the driver prefix convention (clickhouse's
    /// `table.<db>.<table>`), and a DDL-serving driver reads the type
    /// from the id anyway.
    fn object_ddl_extension(
        &self,
        id: &ConnectionId,
        driver: &DriverKind,
        object_id: &str,
    ) -> ConnectionResult<String> {
        let Some(runtime) = self.driver_runtime.get().cloned() else {
            return Err(ConnectionError::NotFound { id: id.clone() });
        };
        // The error mapping stays outside the future (the #2706 shape):
        // the wire error names the serving driver.
        let error_driver = driver.clone();
        let connection_id = id.as_str().to_owned();
        let object_id = object_id.to_owned();
        let error_object_id = object_id.clone();
        let value = runtime::block_on_handed_off(async move {
            let wire = crate::extensions::driver_session::wire_connection_id(&connection_id);
            let node_type = object_id
                .split('.')
                .next()
                .filter(|segment| !segment.is_empty())
                .unwrap_or("table");
            runtime
                .call(
                    connection_id.as_str(),
                    "db.getObjectDDL",
                    serde_json::json!({
                        "connectionId": wire,
                        "nodeId": object_id,
                        "nodeType": node_type,
                    }),
                )
                .await
        })
        .map_err(|message| ConnectionError::driver(error_driver, message))?;
        value["ddl"]
            .as_str()
            .filter(|ddl| !ddl.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| {
                ConnectionError::driver(
                    driver.clone(),
                    format!("db.getObjectDDL answered no ddl for {error_object_id:?}"),
                )
            })
    }

    /// ER diagram catalog (tables + FK edges). Optional neighbourhood around `focus`.
    ///
    /// `database` (#2109) is the object id's database segment: a db-scoped
    /// id loads THAT database's catalog through `pool_for` (an ERD opened
    /// from an analytics table must not preview the connection's database).
    /// `None` — the ConnectionHome workspace-level call — keeps the main
    /// pool, matching the Flutter parity (workspace-scoped to the
    /// connection's database). Only the POOL SELECTION changes;
    /// `postgres_erd::load_schema` keeps its `(pool, …)` shape.
    pub fn erd_schema(
        &self,
        id: &ConnectionId,
        schema: Option<&str>,
        focus: Option<&str>,
        focus_schema: Option<&str>,
        depth: Option<u32>,
        database: Option<&str>,
    ) -> ConnectionResult<super::erd::ErdSchema> {
        let depth = depth.unwrap_or(1) as usize;
        let driver = self
            .driver_of(id)
            .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;
        match driver {
            DriverKind::Sqlite => self.with_sqlite(id, |s| {
                s.with_connection(|c| super::sqlite_erd::load_schema(c, focus, depth))
            }),
            DriverKind::Postgres => self.with_postgres(id, |s| {
                // #2267: the hand-off future must be Send + 'static — the
                // session handle, the database name and the filters are
                // owned for the read (pool_for may CONNECT).
                let session = s.clone_handle();
                let database = database.map(str::to_owned);
                let schema = schema.map(str::to_owned);
                let focus = focus.map(str::to_owned);
                // #2702: the tree node's schema — a bare focus name that
                // exists in several schemas resolves to this one.
                let focus_schema = focus_schema.map(str::to_owned);
                runtime::block_on_handed_off(async move {
                    let pool = match database.as_deref() {
                        Some(db) => session.pool_for(db).await?,
                        None => session.with_pool(|pool| Ok(pool.clone()))?,
                    };
                    super::postgres_erd::load_schema(
                        &pool,
                        schema.as_deref(),
                        focus.as_deref(),
                        focus_schema.as_deref(),
                        depth,
                    )
                })
            }),
            // #2095: MySQL ids stay flat (#2109) — one pool serves the
            // server, and the `schema` parameter names the database the
            // catalog reads (a MySQL tree object's database — an ERD opened
            // from a table previews THAT database); `None`, the
            // workspace-level call, keeps the connection's own database.
            DriverKind::Mysql => self.with_mysql(id, |s| {
                s.with_pool(|pool| {
                    let pool = pool.clone();
                    let schema = schema.map(str::to_owned);
                    let focus = focus.map(str::to_owned);
                    runtime::block_on_handed_off(async move {
                        super::mysql_erd::load_schema(
                            &pool,
                            schema.as_deref(),
                            focus.as_deref(),
                            depth,
                        )
                    })
                })
            }),
            // Exhaustiveness floor: no SQL catalog for Redis/Mongo; an
            // extension id resolves through the driver runtime (#2634) and
            // lands here. #2807 decided — stays honest: the driver wire
            // carries no FK surface (the tree is groups and tables only),
            // so an ERD could only ever be nodes without edges.
            DriverKind::Redis | DriverKind::Mongo | DriverKind::Extension(_) => {
                Err(ConnectionError::UnsupportedDriver { driver })
            }
        }
    }
}

impl ConnectionManager for ConnectionRegistry {
    fn connect(&self, config: ConnectionConfig) -> ConnectionResult<ConnectionId> {
        // Open outside the map lock (disk I/O).
        let session = (self.opener)(config)?;
        let id = session.id().clone();
        let mut map = self.lock()?;
        if map.contains_key(&id) {
            return Err(ConnectionError::AlreadyConnected { id });
        }
        // #2281 review: a re-open of a previously disconnected id must not
        // inherit the old provider — evict before inserting the session.
        if let Ok(mut trees) = self.object_trees.lock() {
            trees.remove(&id);
        }
        map.insert(id.clone(), session);
        Ok(id)
    }

    fn disconnect(&self, id: &ConnectionId) -> ConnectionResult<()> {
        let mut map = self.lock()?;
        let session = map
            .remove(id)
            .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;
        // #2281 R7: the cached provider holds a clone of this session's
        // handle — evict it with the session or the next open of the same
        // id would hand back a tree pinned to a closed handle. Propagate
        // the poison like the sibling locks: a silent swallow here would
        // leave a stale tree for a re-opened id.
        let mut trees = self.tree_lock()?;
        trees.remove(id);
        drop(map);
        session.disconnect()
    }

    fn is_connected(&self, id: &ConnectionId) -> bool {
        if self.lock().map(|m| m.contains_key(id)).unwrap_or(false) {
            return true;
        }
        // #2634: a driver-session connection has no registry session — its
        // liveness registers through the driver runtime, the same lane the
        // tree provider (#2396) reads.
        self.driver_runtime
            .get()
            .is_some_and(|rt| rt.is_alive(id.as_str()))
    }

    fn driver_of(&self, id: &ConnectionId) -> Option<DriverKind> {
        // Poison falls THROUGH to the runtime lane (the is_connected shape)
        // — a poisoned registry map must not hide a live driver session.
        if let Ok(map) = self.lock() {
            if let Some(kind) = map.get(id).map(|s| s.driver()) {
                return Some(kind);
            }
        }
        // #2634: an extension driver's kind registers through the driver
        // runtime — the is_alive gate drops the corpse (#2687), so the
        // data lane sees exactly the sessions the tree (#2396) serves. A
        // driver change tears the old session down first (the store's
        // closeRowSession → ext_driver_stop, #2448), so the lane cannot
        // serve a stale identity.
        let runtime = self.driver_runtime.get()?;
        if !runtime.is_alive(id.as_str()) {
            return None;
        }
        runtime
            .driver_of(id.as_str())
            .map(DriverKind::Extension)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeSession {
        id: ConnectionId,
        driver: DriverKind,
    }

    impl ConnectionSession for FakeSession {
        fn id(&self) -> &ConnectionId {
            &self.id
        }
        fn driver(&self) -> DriverKind {
            self.driver.clone()
        }
        fn disconnect(&self) -> ConnectionResult<()> {
            Ok(())
        }
        fn as_any(&self) -> &dyn Any {
            self
        }
    }

    #[test]
    fn registry_connect_disconnect() {
        let reg = ConnectionRegistry::with_opener(|cfg| {
            assert!(matches!(cfg, ConnectionConfig::Sqlite { .. }));
            Ok(Arc::new(FakeSession {
                id: ConnectionId::from("s1"),
                driver: DriverKind::Sqlite,
            }) as SessionArc)
        });

        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: "/tmp/x.db".into(),
                id: None,
                read_only: false,
            })
            .unwrap();
        assert_eq!(id.as_str(), "s1");
        assert!(reg.is_connected(&id));
        assert_eq!(reg.driver_of(&id), Some(DriverKind::Sqlite));
        reg.disconnect(&id).unwrap();
        assert!(!reg.is_connected(&id));
        let err = reg.disconnect(&id).unwrap_err();
        assert!(matches!(err, ConnectionError::NotFound { .. }));
    }

    #[test]
    fn registry_connect_reuses_stable_id() {
        let reg = ConnectionRegistry::with_opener(|cfg| match cfg {
            ConnectionConfig::Sqlite { id: Some(id), .. } => Ok(Arc::new(FakeSession {
                id: ConnectionId::from(id),
                driver: DriverKind::Sqlite,
            }) as SessionArc),
            _ => panic!("expected sqlite with id"),
        });
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: "/tmp/x.db".into(),
                id: Some("profile-stable".into()),
                read_only: false,
            })
            .unwrap();
        assert_eq!(id.as_str(), "profile-stable");
        reg.disconnect(&id).unwrap();
    }

    /// #2100: the QuickSwitcher's count batch — exact SQLite counts keyed
    /// to the tree's own identity segments (schema "main", no database).
    #[test]
    fn registry_sqlite_row_counts() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("querya_rowcounts_{nanos}.db"));
        let path_str = path.to_string_lossy().to_string();
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE t (id INTEGER PRIMARY KEY);
                 INSERT INTO t (id) VALUES (1), (2);",
            )
            .unwrap();
        }
        let reg = ConnectionRegistry::with_builtin_drivers();
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: path_str,
                id: None,
                read_only: false,
            })
            .unwrap();
        let counts = reg.table_row_counts(&id).unwrap();
        assert_eq!(counts.len(), 1);
        assert_eq!(counts[0].name, "t");
        assert_eq!(counts[0].schema, "main");
        assert_eq!(counts[0].database, None);
        assert_eq!(counts[0].row_count, Some(2));
        reg.disconnect(&id).unwrap();
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn registry_mysql_rejects_empty_host() {
        let reg = ConnectionRegistry::with_builtin_drivers();
        let err = reg
            .connect(ConnectionConfig::Mysql {
                host: "  ".into(),
                port: 3306,
                database: "db".into(),
                user: "u".into(),
                password: None,
                id: None,
                ssl_mode: None,
            })
            .unwrap_err();
        assert!(matches!(err, ConnectionError::InvalidConfig { .. }));
    }

    #[test]
    fn registry_postgres_rejects_empty_host() {
        let reg = ConnectionRegistry::with_builtin_drivers();
        let err = reg
            .connect(ConnectionConfig::Postgres {
                host: "  ".into(),
                port: 5432,
                database: "querya".into(),
                user: "querya".into(),
                password: Some("querya".into()),
                id: None,
                ssl_mode: None,
            })
            .unwrap_err();
        assert!(matches!(err, ConnectionError::InvalidConfig { .. }));
    }

    /// #2077: the editor's script mode may hand `execute_query` a whole
    /// scope — the relaxed gate parses it instead of rejecting with the
    /// strict `single_statement` rule (the UI splits scripts itself and
    /// runs statement at a time; the gate only refuses empties and asks
    /// for the destructive confirmations).
    #[test]
    fn execute_query_allows_multi_statement() {
        let path = std::env::temp_dir().join(format!(
            "querya_reg_guard_{}.db",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = rusqlite::Connection::open(&path).unwrap();
        let reg = ConnectionRegistry::with_builtin_drivers();
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: path.to_string_lossy().into(),
                id: None,
                read_only: false,
            })
            .unwrap();
        reg.execute_query(
            &id,
            "SELECT 1; SELECT 2",
            None,
            None,
            false,
            false,
            None,
            None,
            |_| Ok(()),
        )
        .unwrap();
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn execute_sqlite_query_streams_via_session() {
        let path = std::env::temp_dir().join(format!(
            "querya_reg_query_{}.db",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE t(n INTEGER); INSERT INTO t VALUES (1),(2),(3);")
                .unwrap();
        }
        let reg = ConnectionRegistry::with_builtin_drivers();
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: path.to_string_lossy().into(),
                id: None,
                read_only: false,
            })
            .unwrap();
        let mut events = Vec::new();
        reg.execute_sqlite_query(
            &id,
            "SELECT n FROM t ORDER BY n",
            Some(10),
            None,
            false,
            None,
            |ev| {
                events.push(ev);
                Ok(())
            },
        )
        .unwrap();
        assert!(matches!(events.first(), Some(QueryEvent::Columns { .. })));
        assert!(matches!(
            events.last(),
            Some(QueryEvent::Done { row_count: 3, .. })
        ));
        reg.disconnect(&id).unwrap();
        let _ = std::fs::remove_file(&path);
    }

    /// #2087: `grid_schema` resolves the workspace target's PKs by name;
    /// sqlite rejects a NAMED non-main schema before the session lookup —
    /// sqlite staging writes to `main` only (`quote_qualified_table` drops
    /// the schema), so describing `s.users` while the apply writes
    /// `main.users` would gate Save on the wrong table (security review:
    /// parser/validator differential).
    #[test]
    fn registry_grid_schema_by_name() {
        let path = std::env::temp_dir().join(format!(
            "querya_grid_schema_test_{}.db",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);")
                .unwrap();
        }
        let reg = ConnectionRegistry::with_builtin_drivers();
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: path.to_string_lossy().into(),
                id: None,
                read_only: false,
            })
            .unwrap();

        let schema = reg.grid_schema(&id, None, "users").expect("by name");
        assert_eq!(schema.primary_keys, vec!["id".to_string()]);
        assert!(reg.grid_schema(&id, Some("main"), "users").is_ok());
        assert!(matches!(
            reg.grid_schema(&id, Some("shop"), "users"),
            Err(ConnectionError::InvalidConfig { .. })
        ));
        // An unknown table answers the describe error — Save stays disabled.
        assert!(reg.grid_schema(&id, None, "ghosts").is_err());

        reg.disconnect(&id).unwrap();
        let _ = std::fs::remove_file(&path);
    }
}
