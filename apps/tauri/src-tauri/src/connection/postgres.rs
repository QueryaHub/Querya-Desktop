//! Postgres driver via sqlx (connect + disconnect).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::runtime;
use super::url_sanitize::strip_userinfo;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgSslMode};
use sqlx::{AssertSqlSafe, ConnectOptions, Pool, Postgres};
use std::collections::HashMap;
use std::str::FromStr;
use std::sync::atomic::AtomicBool;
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
/// busy sibling simply survives the eviction's drop until its connections
/// come back, and the evicted entry is already out of the map.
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
    /// limit, returning the first evicted pool — the caller DROPS it
    /// outside this guard (a drop marks the pool closed without the
    /// awaited `close()`, see the eviction site in `pool_for`).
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
        timeout_secs: Option<u64>,
        // #2036: the stream's cancel flag — the pg_cancel_backend watcher.
        cancel: Option<Arc<AtomicBool>>,
        // #2267: the bound comes from the query-side hand-off future.
        emit: impl FnMut(super::query::QueryEvent) -> ConnectionResult<()> + Send + 'static,
    ) -> ConnectionResult<()> {
        self.with_pool(|pool| {
            super::postgres_query::execute_streaming(
                pool,
                sql,
                limit,
                timeout_secs,
                cancel,
                None,
                emit,
            )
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
        timeout_secs: Option<u64>,
        cancel: Option<Arc<AtomicBool>>,
        emit: impl FnMut(super::query::QueryEvent) -> ConnectionResult<()> + Send + 'static,
    ) -> ConnectionResult<()> {
        let session = self.clone_handle();
        let db = database.to_owned();
        let sql = sql.to_owned();
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            super::postgres_query::execute_streaming(
                &pool,
                &sql,
                limit,
                timeout_secs,
                cancel,
                None,
                emit,
            )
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
        // #2109 review: DROP the evicted pool instead of `close()`-ing it.
        // sqlx's `Pool::close` awaits every CHECKED-OUT connection, so
        // the awaited close used to park a new sibling expansion behind a
        // 20s preview stream running on the evicted pool. Dropping is not
        // a leak: `PoolInner::drop` marks the pool closed — idle
        // connections drop immediately, checked-out ones close when
        // released. `disconnect` keeps the graceful awaited close.
        drop(evicted);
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
                sqlx::query(AssertSqlSafe(format!(
                    "SET statement_timeout = {timeout_ms}"
                )))
                .execute(conn)
                .await?;
                Ok(())
            })
        })
        // #2544: the query streamers re-assert the budget with a SESSION-
        // scoped override (#2039) — it would otherwise survive the
        // connection's return to the pool, so a later non-streaming reader
        // (tree/ERD/detail/stats raw sqlx) inherits a stale "No limit" (0)
        // or a tight grid budget. Reset to the pool's budget on release.
        .after_release(move |_conn, _meta| {
            Box::pin(async move {
                sqlx::query(AssertSqlSafe(format!(
                    "SET statement_timeout = {timeout_ms}"
                )))
                .execute(_conn)
                .await?;
                Ok(true)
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
        // #2109 review: the main pool and every sibling close CONCURRENTLY —
        // the sequential for + block_on froze the caller (a Disconnect click
        // on the main thread) for the SUM of the in-flight streams'
        // remainders, one awaited `close()` after another. `join_all`
        // drives all closes on the runtime at once, so the freeze is the
        // MAX remainder instead, and the graceful awaited close stays.
        let mut closing = siblings;
        if let Some(pool) = pool {
            closing.push(pool);
        }
        if !closing.is_empty() {
            // #2454: handed off — Test Connection tears the session down
            // from a tauri worker whose entered context panicked plain
            // `block_on` (#2267 pattern).
            runtime::block_on_handed_off(futures_util::future::join_all(
                closing
                    .into_iter()
                    .map(|pool| async move { pool.close().await }),
            ));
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
    pub ssl_mode: Option<super::ssl::SslMode>,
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
        return Err(ConnectionError::invalid_config(
            "postgres database is empty",
        ));
    }
    if user.is_empty() {
        return Err(ConnectionError::invalid_config("postgres user is empty"));
    }
    if params.port == 0 {
        return Err(ConnectionError::invalid_config("postgres port is 0"));
    }

    // Canonical ssl vocabulary → sqlx enum (#2020); an explicit form value
    // wins over the URL's own `?sslmode=` (the form is the source of truth).
    let ssl_from_form = params.ssl_mode.map(super::ssl::pg_ssl_mode);

    // Also accept full URLs in host for power users (`postgres://…`).
    let opts = if host.contains("://") {
        let mut opts = PgConnectOptions::from_str(host)
            .map_err(|e| ConnectionError::invalid_config(format!("invalid postgres url: {e}")))?;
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
    // #2454: handed off — Test Connection calls this from a tauri worker
    // whose entered context panicked plain `block_on` (#2267 pattern).
    let connect_opts = opts.clone();
    let pool = runtime::block_on_handed_off(async move {
        let res = pg_pool_options(4).connect_with(connect_opts.clone()).await;
        match res {
            Ok(pool) => Ok(pool),
            // #2698: the pool's acquire budget swallows the real connect
            // cause behind a bare `PoolTimedOut` — probe once, directly,
            // to recover it.
            Err(e) => {
                let probe_opts = connect_opts.clone();
                Err(
                    super::error::pool_error(DriverKind::Postgres, e, || probe_opts.connect())
                        .await,
                )
            }
        }
    })?;

    let probe_pool = pool.clone();
    runtime::block_on_handed_off(async move {
        sqlx::query("SELECT 1")
            .execute(&probe_pool)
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A pool with no server behind it — the `SiblingPools` logic never
    /// connects, and `connect_options().get_database()` pins WHICH pool an
    /// eviction returned. Built inside the querya runtime: sqlx spawns the
    /// pool's idle-reaper task at creation, which requires an entered
    /// Tokio context the bare test-harness thread does not have.
    fn lazy_pool(database: &str) -> PgPool {
        runtime::block_on(async move {
            PgPoolOptions::new()
                .connect_lazy_with(PgConnectOptions::new().host("127.0.0.1").database(database))
        })
    }

    fn insert_n(cache: &mut SiblingPools, n: usize) {
        for i in 0..n {
            let name = format!("db{i}");
            assert!(
                cache.insert(&name, lazy_pool(&name)).is_none(),
                "insert {name} must not evict"
            );
        }
    }

    /// #2109 review: `get` TOUCHES the recency order — the cache hit moves
    /// the database to the BACK (most recently used).
    #[test]
    fn get_touches_recency() {
        let mut cache = SiblingPools::new();
        insert_n(&mut cache, 2);
        assert_eq!(cache.recency, ["db0", "db1"]);
        let hit = cache.get("db0").expect("cached pool");
        assert_eq!(hit.connect_options().get_database(), Some("db0"));
        assert_eq!(cache.recency, ["db1", "db0"]);
    }

    /// #2109 review: an insert past the cap evicts the LEAST-recently-used
    /// entry and RETURNS it — the front of the recency list, identified
    /// here by the pool's own connect options.
    #[test]
    fn insert_past_the_cap_evicts_the_least_recently_used() {
        let mut cache = SiblingPools::new();
        insert_n(&mut cache, SIBLING_POOL_CACHE_LIMIT);
        assert_eq!(
            cache.recency.first().map(String::as_str),
            Some("db0"),
            "the cap is full, db0 sits at the FRONT"
        );
        let evicted = cache
            .insert(
                &format!("db{SIBLING_POOL_CACHE_LIMIT}"),
                lazy_pool(&format!("db{SIBLING_POOL_CACHE_LIMIT}")),
            )
            .expect("the overflowing insert evicts");
        assert_eq!(
            evicted.connect_options().get_database(),
            Some("db0"),
            "db0 is the least-recently-used pool"
        );
        assert!(!cache.pools.contains_key("db0"));
        assert_eq!(cache.pools.len(), SIBLING_POOL_CACHE_LIMIT);
        let fresh = format!("db{SIBLING_POOL_CACHE_LIMIT}");
        assert_eq!(
            cache.recency.last().map(String::as_str),
            Some(fresh.as_str()),
            "the fresh pool is the most recently used"
        );
    }

    /// #2109 review: a cache hit after a touch changes the eviction order —
    /// with db0 browsed, the next overflow victim is db1, not db0.
    #[test]
    fn cache_hit_changes_eviction_order() {
        let mut cache = SiblingPools::new();
        insert_n(&mut cache, SIBLING_POOL_CACHE_LIMIT);
        assert!(cache.get("db0").is_some());
        let evicted = cache
            .insert(
                &format!("db{SIBLING_POOL_CACHE_LIMIT}"),
                lazy_pool(&format!("db{SIBLING_POOL_CACHE_LIMIT}")),
            )
            .expect("the overflowing insert evicts");
        assert_eq!(
            evicted.connect_options().get_database(),
            Some("db1"),
            "db0 was touched, so db1 is the least-recently-used pool"
        );
        assert!(cache.pools.contains_key("db0"));
        assert!(!cache.pools.contains_key("db1"));
    }

    /// #2109 review: the defensive drift path — a recency entry WITHOUT a
    /// pool (a map entry removed elsewhere) is dropped from the list and
    /// the eviction scan continues to the next real LRU.
    #[test]
    fn recency_entry_without_a_pool_is_skipped() {
        let mut cache = SiblingPools::new();
        insert_n(&mut cache, SIBLING_POOL_CACHE_LIMIT);
        // Drift: a stale recency entry in FRONT of every real pool.
        cache.recency.insert(0, "ghost".to_owned());
        let evicted = cache
            .insert(
                &format!("db{SIBLING_POOL_CACHE_LIMIT}"),
                lazy_pool(&format!("db{SIBLING_POOL_CACHE_LIMIT}")),
            )
            .expect("the overflowing insert evicts");
        assert_eq!(
            evicted.connect_options().get_database(),
            Some("db0"),
            "the ghost entry is skipped, db0 is the real LRU"
        );
        assert!(!cache.recency.contains(&"ghost".to_owned()));
        assert_eq!(
            cache.recency.first().map(String::as_str),
            Some("db1"),
            "the scan removed the ghost and stopped at the evicted db0"
        );
    }

    /// #2544: the query streamer's session-scoped budget override (#2039,
    /// "No limit" = 0) must not survive the connection's return to the
    /// pool — otherwise a non-streaming reader (tree/ERD/detail/stats raw
    /// sqlx) inherits the stale override. Live-server test; skips without
    /// one, mirroring the other live tests.
    #[test]
    fn live_pg_budget_override_resets_on_release() {
        if std::env::var_os("QUERYA_SKIP_PG").is_some() {
            eprintln!("skip pg budget-reset live test (QUERYA_SKIP_PG)");
            return;
        }
        let host = std::env::var("QUERYA_PG_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port: u16 = std::env::var("QUERYA_PG_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(5432);
        let database = std::env::var("QUERYA_PG_DB").unwrap_or_else(|_| "querya".into());
        let user = std::env::var("QUERYA_PG_USER").unwrap_or_else(|_| "querya".into());
        let password = std::env::var("QUERYA_PG_PASSWORD").unwrap_or_else(|_| "querya".into());
        let session = match open_postgres(PostgresConnectParams {
            host,
            port,
            database,
            user,
            password: Some(password),
            id: None,
            ssl_mode: None,
        }) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip pg budget-reset live test: {e}");
                return;
            }
        };
        session
            .with_pool(|pool| {
                runtime::block_on(async {
                    let pool = pool.clone();
                    // The pool default (`after_connect`, #2022) — every
                    // released connection must carry it again.
                    let baseline: String = sqlx::query_scalar("SHOW statement_timeout")
                        .fetch_one(&pool)
                        .await?;
                    {
                        let mut conn = pool.acquire().await?;
                        // The streamer's "No limit" override (#2039).
                        sqlx::query("SET statement_timeout = '0'")
                            .execute(&mut *conn)
                            .await?;
                        let now: String = sqlx::query_scalar("SHOW statement_timeout")
                            .fetch_one(&mut *conn)
                            .await?;
                        assert_ne!(
                            now, baseline,
                            "the override must land on the checked-out connection"
                        );
                    }
                    // Released → #2544's `after_release` re-asserts the
                    // pool budget. Every pooled connection must show it.
                    for _ in 0..pool.size() {
                        let mut conn = pool.acquire().await?;
                        let after: String = sqlx::query_scalar("SHOW statement_timeout")
                            .fetch_one(&mut *conn)
                            .await?;
                        assert_eq!(
                            after, baseline,
                            "#2544: release must reset the stale budget override"
                        );
                    }
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))
            })
            .expect("budget reset on release");
    }
}
