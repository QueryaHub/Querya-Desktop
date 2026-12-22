//! MySQL driver via sqlx (connect + disconnect).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::runtime;
use super::url_sanitize::strip_userinfo;
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlSslMode};
use sqlx::{AssertSqlSafe, ConnectOptions, MySql, Pool, Row};
use std::str::FromStr;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub type MySqlPool = Pool<MySql>;

pub struct MysqlSession {
    id: ConnectionId,
    host: String,
    port: u16,
    database: String,
    user: String,
    pool: Arc<Mutex<Option<MySqlPool>>>,
}

impl MysqlSession {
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
        }
    }

    pub fn with_pool<T>(
        &self,
        f: impl FnOnce(&MySqlPool) -> ConnectionResult<T>,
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
                .map_err(|_| ConnectionError::io("mysql pool lock poisoned"))?;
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
        // #2036: the stream's cancel flag — the KILL QUERY watcher.
        cancel: Option<Arc<AtomicBool>>,
        // #2267: the bound comes from the query-side hand-off future.
        emit: impl FnMut(super::query::QueryEvent) -> ConnectionResult<()> + Send + 'static,
    ) -> ConnectionResult<()> {
        self.with_pool(|pool| {
            super::mysql_query::execute_streaming(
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
}

impl ConnectionSession for MysqlSession {
    fn id(&self) -> &ConnectionId {
        &self.id
    }

    fn driver(&self) -> DriverKind {
        DriverKind::Mysql
    }

    fn disconnect(&self) -> ConnectionResult<()> {
        let pool = {
            let mut guard = self
                .pool
                .lock()
                .map_err(|_| ConnectionError::io("mysql pool lock poisoned"))?;
            guard.take()
        };
        if let Some(pool) = pool {
            // #2454: handed off — Test Connection tears the session down
            // from a tauri worker whose entered context panicked plain
            // `block_on` (#2267 pattern).
            runtime::block_on_handed_off(async move { pool.close().await });
        }
        Ok(())
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

pub struct MysqlConnectParams {
    pub host: String,
    pub port: u16,
    pub database: String,
    pub user: String,
    pub password: Option<String>,
    pub id: Option<ConnectionId>,
    /// Canonical ssl mode (the `ssl` vocabulary, #2020); `None` →
    /// `Preferred`, and on the URL path whatever the URI carried.
    pub ssl_mode: Option<super::ssl::SslMode>,
}

/// Open a MySQL pool and return a live session.
pub fn open_mysql(params: MysqlConnectParams) -> ConnectionResult<MysqlSession> {
    let host = params.host.trim();
    let database = params.database.trim();
    let user = params.user.trim();
    if host.is_empty() {
        return Err(ConnectionError::invalid_config("mysql host is empty"));
    }
    if database.is_empty() {
        return Err(ConnectionError::invalid_config("mysql database is empty"));
    }
    if user.is_empty() {
        return Err(ConnectionError::invalid_config("mysql user is empty"));
    }
    if params.port == 0 {
        return Err(ConnectionError::invalid_config("mysql port is 0"));
    }

    // Canonical ssl vocabulary → sqlx enum (#2020); an explicit form value
    // wins over the URI's own ssl params (the form is the source of truth).
    let ssl_from_form = params.ssl_mode.map(super::ssl::mysql_ssl_mode);

    let opts = if host.contains("://") {
        let mut opts = MySqlConnectOptions::from_str(host)
            .map_err(|e| ConnectionError::invalid_config(format!("invalid mysql url: {e}")))?;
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
        let mut opts = MySqlConnectOptions::new()
            .host(host)
            .port(params.port)
            .username(user)
            .database(database)
            // TLS by default (#2020) — `preferred` upgrades when the server
            // offers it and degrades to plaintext otherwise.
            .ssl_mode(ssl_from_form.unwrap_or(MySqlSslMode::Preferred));
        if let Some(pw) = params.password.as_deref() {
            opts = opts.password(pw);
        }
        opts
    };

    let id = params
        .id
        .filter(|i| !i.as_str().trim().is_empty())
        .unwrap_or_default();

    // Server-side cancellation for slow statements (#2022): every pooled
    // connection enforces the query budget, so a heavy SELECT cannot hang
    // the caller (or an MCP task) forever.
    let timeout_ms = super::query_timeout().as_millis();
    // #2454: handed off — Test Connection calls this from a tauri worker
    // whose entered context panicked plain `block_on` (#2267 pattern).
    let probe_opts = opts.clone();
    let pool = runtime::block_on_handed_off(async move {
        let res = MySqlPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(8))
            // Server-side cancellation for slow SELECTs (#2022).
            .after_connect(move |conn, _meta| {
                Box::pin(async move {
                    sqlx::query(AssertSqlSafe(format!(
                        "SET SESSION max_execution_time = {timeout_ms}"
                    )))
                    .execute(conn)
                    .await?;
                    Ok(())
                })
            })
            // #2544: the query streamer's `SET SESSION max_execution_time`
            // override (#2039) survives the connection's return to the pool
            // — reset it on release so a later non-streaming reader
            // (tree/ERD/detail raw sqlx) never inherits a stale "No limit"
            // (0) or a tight grid budget.
            .after_release(move |_conn, _meta| {
                Box::pin(async move {
                    sqlx::query(AssertSqlSafe(format!(
                        "SET SESSION max_execution_time = {timeout_ms}"
                    )))
                    .execute(_conn)
                    .await?;
                    Ok(true)
                })
            })
            .connect_with(opts)
            .await;
        match res {
            Ok(pool) => Ok(pool),
            // #2698: the pool's acquire budget swallows the real connect
            // cause behind a bare `PoolTimedOut` — probe once, directly,
            // to recover it.
            Err(e) => {
                Err(super::error::pool_error(DriverKind::Mysql, e, || probe_opts.connect()).await)
            }
        }
    })?;

    let probe_pool = pool.clone();
    runtime::block_on_handed_off(async move {
        sqlx::query("SELECT 1")
            .execute(&probe_pool)
            .await
            .map_err(|e| ConnectionError::driver(DriverKind::Mysql, e.to_string()))
    })?;

    Ok(MysqlSession {
        id,
        host: strip_userinfo(host),
        port: params.port,
        database: database.to_owned(),
        user: user.to_owned(),
        pool: Arc::new(Mutex::new(Some(pool))),
    })
}

/// MySQL 8 reports information_schema strings as `VARBINARY`/`BLOB` on the
/// wire, and `Row::get::<String>` panics on that mismatch (#2268) — fatal
/// under `panic = "abort"`, which turns one bad metadata row into a dead
/// app instead of a failed command. Decode through `String`, then raw
/// bytes. The lossy fallback is tolerable for metadata identity: ids also
/// carry driver/kind/schema/parent, so a collision merges two rows of one
/// listing, never mis-parents a node. Callers map the error into their own
/// taxonomy; the object tree and the staging introspection share this
/// because the whole MySQL family decodes metadata this way.
pub fn decode_text(row: &sqlx::mysql::MySqlRow, index: usize) -> Result<String, sqlx::Error> {
    row.try_get::<String, _>(index).or_else(|e| {
        row.try_get::<Vec<u8>, _>(index)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .map_err(|_| e)
    })
}

/// [`decode_text`] for a nullable column (COLUMN_DEFAULT): SQL NULL stays
/// `None`, the byte fallback applies to a present value only.
pub fn decode_opt_text(
    row: &sqlx::mysql::MySqlRow,
    index: usize,
) -> Result<Option<String>, sqlx::Error> {
    row.try_get::<Option<String>, _>(index).or_else(|e| {
        row.try_get::<Option<Vec<u8>>, _>(index)
            .map(|o| o.map(|b| String::from_utf8_lossy(&b).into_owned()))
            .map_err(|_| e)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_host() {
        let err = open_mysql(MysqlConnectParams {
            host: "  ".into(),
            port: 3306,
            database: "db".into(),
            user: "u".into(),
            password: None,
            id: None,
            ssl_mode: None,
        });
        assert!(matches!(err, Err(ConnectionError::InvalidConfig { .. })));
    }

    #[test]
    fn rejects_zero_port() {
        let err = open_mysql(MysqlConnectParams {
            host: "localhost".into(),
            port: 0,
            database: "db".into(),
            user: "u".into(),
            password: None,
            id: None,
            ssl_mode: None,
        });
        assert!(matches!(err, Err(ConnectionError::InvalidConfig { .. })));
    }

    /// #2544: the query streamer's session-scoped `max_execution_time`
    /// override (#2039, "No limit" = 0) must not survive the connection's
    /// return to the pool — otherwise a non-streaming reader (tree/ERD/
    /// detail raw sqlx) inherits the stale override. Live-server test;
    /// skips without one, mirroring the other live tests.
    #[test]
    fn live_mysql_budget_override_resets_on_release() {
        if std::env::var_os("QUERYA_SKIP_MYSQL").is_some() {
            eprintln!("skip mysql budget-reset live test (QUERYA_SKIP_MYSQL)");
            return;
        }
        let host = std::env::var("QUERYA_MYSQL_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port: u16 = std::env::var("QUERYA_MYSQL_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(3306);
        let database = std::env::var("QUERYA_MYSQL_DB").unwrap_or_else(|_| "querya".into());
        let user = std::env::var("QUERYA_MYSQL_USER").unwrap_or_else(|_| "querya".into());
        let password = std::env::var("QUERYA_MYSQL_PASSWORD").unwrap_or_else(|_| "querya".into());
        let session = match open_mysql(MysqlConnectParams {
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
                eprintln!("skip mysql budget-reset live test: {e}");
                return;
            }
        };
        session
            .with_pool(|pool| {
                runtime::block_on(async {
                    let pool = pool.clone();
                    // The pool default (`after_connect`, #2022) — every
                    // released connection must carry it again. CAST AS
                    // SIGNED: the session variable is BIGINT UNSIGNED on
                    // MySQL 8 (CI), which `i64` cannot decode.
                    let baseline: i64 =
                        sqlx::query_scalar("SELECT CAST(@@session.max_execution_time AS SIGNED)")
                            .fetch_one(&pool)
                            .await?;
                    {
                        let mut conn = pool.acquire().await?;
                        // The streamer's "No limit" override (#2039).
                        sqlx::query("SET SESSION max_execution_time = 0")
                            .execute(&mut *conn)
                            .await?;
                        let now: i64 = sqlx::query_scalar(
                            "SELECT CAST(@@session.max_execution_time AS SIGNED)",
                        )
                        .fetch_one(&mut *conn)
                        .await?;
                        assert_eq!(
                            now, 0,
                            "the override must land on the checked-out connection"
                        );
                    }
                    // Released → #2544's `after_release` re-asserts the
                    // pool budget. Every pooled connection must show it.
                    for _ in 0..pool.size() {
                        let mut conn = pool.acquire().await?;
                        let after: i64 = sqlx::query_scalar(
                            "SELECT CAST(@@session.max_execution_time AS SIGNED)",
                        )
                        .fetch_one(&mut *conn)
                        .await?;
                        assert_eq!(
                            after, baseline,
                            "#2544: release must reset the stale budget override"
                        );
                    }
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(|e| ConnectionError::driver(DriverKind::Mysql, e.to_string()))
            })
            .expect("budget reset on release");
    }
}
