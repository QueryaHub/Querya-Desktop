//! Postgres driver via sqlx (connect + disconnect).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::runtime;
use super::url_sanitize::strip_userinfo;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgSslMode};
use sqlx::{Pool, Postgres};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub type PgPool = Pool<Postgres>;

pub struct PostgresSession {
    id: ConnectionId,
    host: String,
    port: u16,
    database: String,
    user: String,
    pool: Arc<Mutex<Option<PgPool>>>,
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
        if let Some(pool) = pool {
            runtime::block_on(pool.close());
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

    // Server-side cancellation for slow statements (#2022): every pooled
    // connection enforces the query budget, so a CROSS JOIN cannot hang the
    // caller (or an MCP task) forever.
    let timeout_ms = super::query_timeout().as_millis();
    let pool = runtime::block_on(async {
        PgPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(8))
            .after_connect(move |conn, _meta| {
                Box::pin(async move {
                    sqlx::query(&format!("SET statement_timeout = {timeout_ms}"))
                        .execute(conn)
                        .await?;
                    Ok(())
                })
            })
            .connect_with(opts)
            .await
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
    })
}
