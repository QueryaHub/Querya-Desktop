//! Postgres driver via sqlx (connect + disconnect).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::runtime;
use super::url_sanitize::strip_userinfo;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgSslMode};
use sqlx::{Pool, Postgres};
use std::collections::HashMap;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub type PgPool = Pool<Postgres>;

/// #2109: sibling tree-read pools are small — they only serve the object
/// tree and the per-database detail views, so two connections each; the
/// main pool (queries, staging, ERD) keeps the full budget.
const SIBLING_POOL_CONNECTIONS: u32 = 2;

/// #2109 review: the sibling-pool cache is BOUNDED — an eager loadSubtree
/// over a many-database server would otherwise keep a 2-connection pool
/// per browsed database alive until disconnect. 8 siblings (≤16
/// connections worst case) covers a realistic multi-database session —
/// more than the CI seed's two, far below a server with hundreds of
/// databases — and overflow evicts the least-recently-used pool.
const SIBLING_POOL_CACHE_LIMIT: usize = 8;

/// #2109 review: recency-tracked sibling-pool cache — a hand-rolled LRU
/// (a recency `Vec<String>` + the pool map, no new deps). Recency order:
/// BACK = most recently used; eviction removes the FRONT when an insert
/// overflows the limit.
///
/// Eviction only ever runs inside [`SiblingPools::insert`], i.e. while
/// `pool_for` is connecting a NEW sibling — never while a stream holds a
/// pool: `pool_for` callers hold `PgPool` clones (Arc handles), so a
/// busy sibling simply survives its `close()` until its connections come
/// back, and the evicted entry is already out of the map.
struct SiblingPools {
    pools: HashMap<String, PgPool>,
    recency: Vec<String>,
}

impl SiblingPools {
    fn new() -> Self {
        Self {
            pools: HashMap::new(),
            recency: Vec::new(),
        }
    }

    /// Look up a cached pool and touch its recency.
    fn get(&mut self, database: &str) -> Option<PgPool> {
        let pool = self.pools.get(database).cloned();
        if pool.is_some() {
            self.touch(database);
        }
        pool
    }

    fn touch(&mut self, database: &str) {
        if let Some(pos) = self.recency.iter().position(|d| d == database) {
            self.recency.remove(pos);
        }
        self.recency.push(database.to_owned());
    }

    /// Insert a fresh pool and evict least-recently-used entries past the
    /// limit, returning the first evicted pool for the caller to close
    /// (closing awaits, so it happens OUTSIDE this guard).
    fn insert(&mut self, database: &str, pool: PgPool) -> Option<PgPool> {
        self.pools.insert(database.to_owned(), pool.clone());
        self.touch(database);
        let mut evicted = None;
        while self.pools.len() > SIBLING_POOL_CACHE_LIMIT {
            let Some(lru) = self.recency.first().cloned() else {
                break;
            };
            self.recency.remove(0);
            match self.pools.remove(&lru) {
                Some(p) => {
                    evicted = Some(p);
                    break;
                }
                // Defensive: a recency entry without a pool (drift) is
                // dropped from the list and the scan continues.
                None => continue,
            }
        }
        evicted
    }
}

pub struct PostgresSession {
    id: ConnectionId,
    host: String,
    port: u16,
    database: String,
    user: String,
    pool: Arc<Mutex<Option<PgPool>>>,
    /// #2109: the options this session connected with — sibling pools for
    /// the multi-database tree clone them with a different `database`.
    opts: PgConnectOptions,
    /// #2109: per-sibling-database pools, keyed by database name. Shared
    /// with every `clone_handle` so the cached tree provider and the
    /// registry session see the same pools (and `disconnect` closes them).
    /// #2109 review: bounded by `SIBLING_POOL_CACHE_LIMIT` with LRU
    /// eviction — see [`SiblingPools`].
    siblings: Arc<Mutex<SiblingPools>>,
}

impl PostgresSession {
    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn database(&self) -> &str {
        &self.database
    }

    pub fn user(&self) -> &str {
        &self.user
    }

    pub fn clone_handle(&self) -> Self {
        Self {
            id: self.id.clone(),
            host: self.host.clone(),
            port: self.port,
            database: self.database.clone(),
            user: self.user.clone(),
            pool: Arc::clone(&self.pool),
            // #2109: handles share the connect options and the sibling-pool
            // cache — a cloned tree keeps seeing pools the session opened.
            opts: self.opts.clone(),
            siblings: Arc::clone(&self.siblings),
        }
    }

    pub fn with_pool<T>(
        &self,
        f: impl FnOnce(&PgPool) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        // Clone the handle out from under the guard and drop the lock
        // before the stream runs: the pools are Arc-backed clones, so the
        // guard only covers the hand-off. A guard held across `block_on`
        // serialized every concurrent query through one lock slot (R2) —
        // UI and MCP waits behind each other's streams.
        let pool = {
            let guard = self
                .pool
                .lock()
                .map_err(|_| ConnectionError::io("postgres pool lock poisoned"))?;
            guard
                .as_ref()
                .ok_or_else(|| ConnectionError::Disconnected {
                    id: self.id.clone(),
                })?
                .clone()
        };
        f(&pool)
    }

    pub fn execute_streaming(
        &self,
        sql: &str,
        limit: Option<usize>,
        // #2267: the bound comes from the query-side hand-off future.
        emit: impl FnMut(super::query::QueryEvent) -> ConnectionResult<()> + Send + 'static,
    ) -> ConnectionResult<()> {
        self.with_pool(|pool| {
            super::postgres_query::execute_streaming(pool, sql, limit, None, emit)
        })
    }

    /// #2109: like [`execute_streaming`], but the stream runs on the pool
    /// serving `database` — data paths (table preview, staging, ERD) route
    /// through the object id's database segment instead of the connection's
    /// own database. `pool_for` returns the MAIN pool when `database` IS
    /// the connected one, so callers may pass it unconditionally.
    ///
    /// The SQL text is owned for the hand-off future (Send + 'static,
    /// #2267) — the sibling lookup happens inside it, because `pool_for`
    /// may connect.
    pub fn execute_streaming_in(
        &self,
        database: &str,
        sql: &str,
        limit: Option<usize>,
        emit: impl FnMut(super::query::QueryEvent) -> ConnectionResult<()> + Send + 'static,
    ) -> ConnectionResult<()> {
        let session = self.clone_handle();
        let db = database.to_owned();
        let sql = sql.to_owned();
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            super::postgres_query::execute_streaming(&pool, &sql, limit, None, emit)
        })
    }

    /// #2109: the pool serving one tree database — the main pool when it IS
    /// the connected database, otherwise a cached sibling pool connected
    /// with the same options and a different `database` (tree reads only:
    /// `SIBLING_POOL_CONNECTIONS` connections, the same 8s acquire budget
    /// and #2022 statement_timeout hook).
    ///
    /// ASYNC by design: the tree/detail paths await it inside their
    /// `block_on_handed_off` futures — a `block_on` here would nest an
    /// entered runtime context (#2267 lesson).
    pub async fn pool_for(&self, database: &str) -> ConnectionResult<PgPool> {
        if database == self.database {
            return self.with_pool(|pool| Ok(pool.clone()));
        }
        // #2109 review: `get` touches the recency order — a pool the user
        // keeps browsing must not be evicted as least-recently-used.
        let cached = self
            .siblings
            .lock()
            .map_err(|_| ConnectionError::io("postgres sibling pool lock poisoned"))?
            .get(database);
        if let Some(pool) = cached {
            return Ok(pool);
        }
        let opts = self.opts.clone().database(database);
        let pool = pg_pool_options(SIBLING_POOL_CONNECTIONS)
            .connect_with(opts)
            .await
            .map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))?;
        // #2109 review: two concurrent expansions of the same not-yet-cached
        // sibling both miss the check above and both connect — the loser
        // re-checks and returns the winner's pool instead of overwriting it
        // (the extra pool closes when this one drops).
        let evicted = {
            let mut guard = self
                .siblings
                .lock()
                .map_err(|_| ConnectionError::io("postgres sibling pool lock poisoned"))?;
            if let Some(existing) = guard.get(database) {
                return Ok(existing);
            }
            guard.insert(database, pool.clone())
        };
        // #2109 review: the LRU eviction's `close()` awaits, so it happens
        // outside the guard — and only while connecting a NEW sibling
        // (never mid-stream: callers hold pool clones, see `SiblingPools`).
        if let Some(evicted) = evicted {
            evicted.close().await;
        }
        Ok(pool)
    }
}

/// Pool options shared by the main and the sibling pools (#2109): the 8s
/// acquire budget and the #2022 server-side cancellation hook, so a slow
/// sibling-database tree read cannot hang the caller any longer than a
/// main-pool query can.
fn pg_pool_options(max_connections: u32) -> PgPoolOptions {
    let timeout_ms = super::query_timeout().as_millis();
    PgPoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(Duration::from_secs(8))
        .after_connect(move |conn, _meta| {
            Box::pin(async move {
                sqlx::query(&format!("SET statement_timeout = {timeout_ms}"))
                    .execute(conn)
                    .await?;
                Ok(())
            })
        })
}

impl ConnectionSession for PostgresSession {
    fn id(&self) -> &ConnectionId {
        &self.id
    }

    fn driver(&self) -> DriverKind {
        DriverKind::Postgres
    }

    fn disconnect(&self) -> ConnectionResult<()> {
        let pool = {
            let mut guard = self
                .pool
                .lock()
                .map_err(|_| ConnectionError::io("postgres pool lock poisoned"))?;
            guard.take()
        };
        // #2109: the sibling tree-read pools die with the session — take
        // the whole cache in one shot. #2109 review: a racing `pool_for`
        // CAN still insert after this drain (the map is shared); that pool
        // closes when the session handle drops, so nothing leaks
        // permanently.
        let siblings: Vec<PgPool> = {
            let mut guard = self
                .siblings
                .lock()
                .map_err(|_| ConnectionError::io("postgres sibling pool lock poisoned"))?;
            let taken = std::mem::take(&mut guard.pools);
            guard.recency.clear();
            taken.into_values().collect()
        };
        if let Some(pool) = pool {
            runtime::block_on(pool.close());
        }
        for sibling in siblings {
            runtime::block_on(sibling.close());
        }
        Ok(())
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

pub struct PostgresConnectParams {
    pub host: String,
    pub port: u16,
    pub database: String,
    pub user: String,
    pub password: Option<String>,
    pub id: Option<ConnectionId>,
    /// Canonical ssl mode (the `ssl` vocabulary, #2020); `None` →
    /// `Prefer`, and on the URL path whatever `?sslmode=` said.
    pub ssl_mode: Option<String>,
}

/// Open a Postgres pool and return a live session.
pub fn open_postgres(params: PostgresConnectParams) -> ConnectionResult<PostgresSession> {
    let host = params.host.trim();
    let database = params.database.trim();
    let user = params.user.trim();
    if host.is_empty() {
        return Err(ConnectionError::invalid_config("postgres host is empty"));
    }
    if database.is_empty() {
        return Err(ConnectionError::invalid_config("postgres database is empty"));
    }
    if user.is_empty() {
        return Err(ConnectionError::invalid_config("postgres user is empty"));
    }
    if params.port == 0 {
        return Err(ConnectionError::invalid_config("postgres port is 0"));
    }

    // Canonical ssl vocabulary → sqlx enum (#2020); an explicit form value
    // wins over the URL's own `?sslmode=` (the form is the source of truth).
    let ssl_from_form = match params.ssl_mode.as_deref() {
        Some(raw) => Some(
            super::ssl::pg_ssl_mode(raw)
                .map_err(ConnectionError::invalid_config)?,
        ),
        None => None,
    };

    // Also accept full URLs in host for power users (`postgres://…`).
    let opts = if host.contains("://") {
        let mut opts = PgConnectOptions::from_str(host).map_err(|e| {
            ConnectionError::invalid_config(format!("invalid postgres url: {e}"))
        })?;
        // Persisted URLs are stripped of userinfo by the command layer and the
        // form fields are the source of truth (#2021) — re-apply them so a
        // stripped URL + resolved password/user still connects.
        opts = opts.username(user).database(database);
        if let Some(pw) = params.password.as_deref().filter(|s| !s.is_empty()) {
            opts = opts.password(pw);
        }
        if let Some(ssl) = ssl_from_form {
            opts = opts.ssl_mode(ssl);
        }
        opts
    } else {
        let mut opts = PgConnectOptions::new()
            .host(host)
            .port(params.port)
            .username(user)
            .database(database)
            // TLS by default (#2020) — `prefer` upgrades when the server
            // offers it and degrades to plaintext otherwise.
            .ssl_mode(ssl_from_form.unwrap_or(PgSslMode::Prefer));
        if let Some(pw) = params.password.as_deref() {
            opts = opts.password(pw);
        }
        opts
    };

    let id = params
        .id
        .filter(|i| !i.as_str().trim().is_empty())
        .unwrap_or_default();

    // The pool carries the #2022 server-side cancellation hook
    // (`pg_pool_options`); the options are kept on the session so #2109's
    // sibling pools clone them per database.
    let pool = runtime::block_on(async {
        pg_pool_options(4).connect_with(opts.clone()).await
    })
    .map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))?;

    runtime::block_on(async {
        sqlx::query("SELECT 1")
            .execute(&pool)
            .await
            .map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))
    })?;

    Ok(PostgresSession {
        id,
        host: strip_userinfo(host),
        port: params.port,
        database: database.to_owned(),
        user: user.to_owned(),
        pool: Arc::new(Mutex::new(Some(pool))),
        opts,
        siblings: Arc::new(Mutex::new(SiblingPools::new())),
    })
}
