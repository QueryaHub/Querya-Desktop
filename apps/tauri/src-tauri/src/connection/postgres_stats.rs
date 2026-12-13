//! Postgres overview stats (#2109 — Flutter PostgresStatsView parity:
//! the server settings, the backend counts and the per-database table.
//! The static snapshot without the history charts).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::postgres::PostgresSession;
use super::runtime;
use serde::Serialize;
use sqlx::Row;
use std::collections::HashMap;
use std::fmt::Display;

/// One `pg_stat_database` row joined with `pg_database`'s size.
#[derive(Debug, Clone, Serialize)]
pub struct PgDatabaseStats {
    pub name: String,
    pub size_bytes: i64,
    pub num_backends: i32,
    pub xact_commit: i64,
    pub xact_rollback: i64,
    pub blks_read: i64,
    pub blks_hit: i64,
    pub tup_returned: i64,
    pub tup_fetched: i64,
    pub tup_inserted: i64,
    pub tup_updated: i64,
    pub tup_deleted: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PostgresOverview {
    pub version: String,
    pub uptime_seconds: i64,
    pub max_connections: String,
    pub shared_buffers: String,
    pub work_mem: String,
    pub effective_cache_size: String,
    pub data_directory: String,
    pub listen_addresses: String,
    pub server_encoding: String,
    pub timezone: String,
    pub backends_total: i64,
    pub backends_active: i64,
    pub backends_idle: i64,
    pub current_db_size_bytes: i64,
    pub databases: Vec<PgDatabaseStats>,
}

fn pg_err(message: impl Display) -> ConnectionError {
    ConnectionError::driver(DriverKind::Postgres, message.to_string())
}

pub fn fetch_overview(session: &PostgresSession) -> ConnectionResult<PostgresOverview> {
    session.with_pool(|pool| {
        let pool = pool.clone();
        runtime::block_on_handed_off(async move {
            let version: String =
                sqlx::query_scalar("SELECT version()")
                    .fetch_one(&pool)
                    .await
                    .map_err(pg_err)?;
            let uptime_seconds: i64 = sqlx::query_scalar(
                "SELECT EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))::bigint",
            )
            .fetch_one(&pool)
            .await
            .map_err(pg_err)?;

            let setting_rows = sqlx::query(
                "SELECT name, setting FROM pg_settings
                 WHERE name IN ('max_connections', 'shared_buffers', 'work_mem',
                               'effective_cache_size', 'data_directory',
                               'listen_addresses', 'server_encoding', 'timezone')",
            )
            .fetch_all(&pool)
            .await
            .map_err(pg_err)?;
            let mut settings: HashMap<String, String> = HashMap::new();
            for row in setting_rows {
                settings.insert(
                    row.get::<String, _>("name"),
                    row.get::<String, _>("setting"),
                );
            }
            let setting = |key: &str| settings.get(key).cloned().unwrap_or_default();

            let backends = sqlx::query(
                "SELECT count(*) AS total,
                        count(*) FILTER (WHERE state = 'active') AS active,
                        count(*) FILTER (WHERE state = 'idle') AS idle
                 FROM pg_stat_activity",
            )
            .fetch_one(&pool)
            .await
            .map_err(pg_err)?;
            let backends_total: i64 = backends.get("total");
            let backends_active: i64 = backends.get("active");
            let backends_idle: i64 = backends.get("idle");

            let current_db_size_bytes: i64 =
                sqlx::query_scalar("SELECT pg_database_size(current_database())")
                    .fetch_one(&pool)
                    .await
                    .map_err(pg_err)?;

            let db_rows = sqlx::query(
                "SELECT d.datname AS name,
                        pg_database_size(d.oid) AS size_bytes,
                        s.numbackends, s.xact_commit, s.xact_rollback,
                        s.blks_read, s.blks_hit,
                        s.tup_returned, s.tup_fetched, s.tup_inserted,
                        s.tup_updated, s.tup_deleted
                 FROM pg_database d
                 JOIN pg_stat_database s ON s.datid = d.oid
                 ORDER BY d.datname",
            )
            .fetch_all(&pool)
            .await
            .map_err(pg_err)?;
            let databases = db_rows
                .into_iter()
                .map(|row| PgDatabaseStats {
                    name: row.get("name"),
                    size_bytes: row.get("size_bytes"),
                    num_backends: row.get("numbackends"),
                    xact_commit: row.get("xact_commit"),
                    xact_rollback: row.get("xact_rollback"),
                    blks_read: row.get("blks_read"),
                    blks_hit: row.get("blks_hit"),
                    tup_returned: row.get("tup_returned"),
                    tup_fetched: row.get("tup_fetched"),
                    tup_inserted: row.get("tup_inserted"),
                    tup_updated: row.get("tup_updated"),
                    tup_deleted: row.get("tup_deleted"),
                })
                .collect();

            Ok(PostgresOverview {
                version,
                uptime_seconds,
                max_connections: setting("max_connections"),
                shared_buffers: setting("shared_buffers"),
                work_mem: setting("work_mem"),
                effective_cache_size: setting("effective_cache_size"),
                data_directory: setting("data_directory"),
                listen_addresses: setting("listen_addresses"),
                server_encoding: setting("server_encoding"),
                timezone: setting("timezone"),
                backends_total,
                backends_active,
                backends_idle,
                current_db_size_bytes,
                databases,
            })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::postgres::{open_postgres, PostgresConnectParams};

    /// #2109: the overview against a real server — the CI container
    /// runs it; without one it skips like the tree live tests.
    #[test]
    fn live_postgres_overview_reports_the_server() {
        if std::env::var_os("QUERYA_SKIP_PG").is_some() {
            eprintln!("skip postgres overview live test (QUERYA_SKIP_PG)");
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
                eprintln!("skip postgres overview live test: {e}");
                return;
            },
        };
        let overview = fetch_overview(&session).expect("overview");
        assert!(!overview.version.is_empty(), "version empty");
        assert!(!overview.databases.is_empty(), "no databases listed");
        assert!(
            overview.current_db_size_bytes > 0,
            "current db size: {}",
            overview.current_db_size_bytes
        );
        assert!(!overview.max_connections.is_empty(), "settings missing");
    }
}