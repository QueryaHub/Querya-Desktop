//! MySQL overview stats (#2109 — Flutter MysqlStatsView parity:
//! `SHOW GLOBAL STATUS`/`VARIABLES` subset + the per-schema size and
//! table-count table).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::mysql::{decode_text, MysqlSession};
use super::runtime;
use serde::Serialize;
use sqlx::Row;
use std::collections::HashMap;

/// One `information_schema.TABLES` group — the per-schema row.
#[derive(Debug, Clone, Serialize)]
pub struct MySqlSchemaStats {
    pub name: String,
    pub size_bytes: i64,
    pub table_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MySqlOverview {
    pub version: String,
    pub uptime_seconds: i64,
    pub threads_connected: i64,
    pub threads_running: i64,
    pub max_used_connections: i64,
    pub max_connections: i64,
    pub questions: i64,
    pub slow_queries: i64,
    pub connections: i64,
    pub aborted_connects: i64,
    pub open_tables: i64,
    pub bytes_received: i64,
    pub bytes_sent: i64,
    pub innodb_buffer_pool_size: i64,
    pub datadir: String,
    pub character_set_server: String,
    /// #2109 review — the Server card carries Flutter's Collation and Port
    /// rows too (mysql_stats_view.dart:552-573; the values ride the
    /// SHOW GLOBAL VARIABLES map mysql_connection.dart:834-835 reads).
    pub collation_server: String,
    pub port: String,
    pub schemas: Vec<MySqlSchemaStats>,
}

fn mysql_err(message: impl std::fmt::Display) -> ConnectionError {
    ConnectionError::driver(DriverKind::Mysql, message.to_string())
}

pub fn fetch_overview(session: &MysqlSession) -> ConnectionResult<MySqlOverview> {
    session.with_pool(|pool| {
        let pool = pool.clone();
        runtime::block_on_handed_off(async move {
            let version: String = sqlx::query_scalar("SELECT VERSION()")
                .fetch_one(&pool)
                .await
                .map_err(mysql_err)?;

            // SHOW replies carry the same VARBINARY risk as information_schema
            // (#2268): both columns decode through decode_text.
            let status_rows = sqlx::query("SHOW GLOBAL STATUS")
                .fetch_all(&pool)
                .await
                .map_err(mysql_err)?;
            let mut status: HashMap<String, i64> = HashMap::new();
            for row in status_rows {
                let name = decode_text(&row, 0).map_err(mysql_err)?;
                let value = decode_text(&row, 1).map_err(mysql_err)?;
                status.insert(name, value.trim().parse().unwrap_or(0));
            }

            let var_rows = sqlx::query("SHOW GLOBAL VARIABLES")
                .fetch_all(&pool)
                .await
                .map_err(mysql_err)?;
            let mut vars: HashMap<String, String> = HashMap::new();
            for row in var_rows {
                let name = decode_text(&row, 0).map_err(mysql_err)?;
                let value = decode_text(&row, 1).map_err(mysql_err)?;
                vars.insert(name, value);
            }
            let stat = |key: &str| status.get(key).copied().unwrap_or(0);
            let var = |key: &str| vars.get(key).cloned().unwrap_or_default();
            let var_num = |key: &str| var(key).trim().parse::<i64>().unwrap_or(0);

            let schema_rows = sqlx::query(
                // #2109 review: SUM of BIGINT UNSIGNED columns is DECIMAL in
                // MySQL — sqlx cannot decode that as i64 (error: "SQL type
                // DECIMAL"), so the CAST pins it back to SIGNED.
                "SELECT TABLE_SCHEMA AS name,
                        CAST(COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS SIGNED)
                          AS size_bytes,
                        COUNT(*) AS table_count
                 FROM information_schema.TABLES
                 WHERE TABLE_SCHEMA NOT IN
                   ('information_schema', 'mysql', 'performance_schema', 'sys')
                 GROUP BY TABLE_SCHEMA
                 ORDER BY TABLE_SCHEMA",
            )
            .fetch_all(&pool)
            .await
            .map_err(mysql_err)?;
            let schemas = schema_rows
                .into_iter()
                .map(|row| -> ConnectionResult<MySqlSchemaStats> {
                    Ok(MySqlSchemaStats {
                        name: decode_text(&row, 0).map_err(mysql_err)?,
                        size_bytes: row.get::<i64, _>("size_bytes"),
                        table_count: row.get::<i64, _>("table_count"),
                    })
                })
                .collect::<ConnectionResult<Vec<_>>>()?;

            Ok(MySqlOverview {
                version,
                uptime_seconds: stat("Uptime"),
                threads_connected: stat("Threads_connected"),
                threads_running: stat("Threads_running"),
                max_used_connections: stat("Max_used_connections"),
                max_connections: var_num("max_connections"),
                questions: stat("Questions"),
                slow_queries: stat("Slow_queries"),
                connections: stat("Connections"),
                aborted_connects: stat("Aborted_connects"),
                open_tables: stat("Open_tables"),
                bytes_received: stat("Bytes_received"),
                bytes_sent: stat("Bytes_sent"),
                innodb_buffer_pool_size: var_num("innodb_buffer_pool_size"),
                datadir: var("datadir"),
                character_set_server: var("character_set_server"),
                // #2109 review — mysql_stats_view.dart:552-573 Server card:
                // Collation and Port rows next to the charset.
                collation_server: var("collation_server"),
                port: var("port"),
                schemas,
            })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::mysql::{open_mysql, MysqlConnectParams};

    /// #2109: the overview against a real server — the CI container
    /// runs it; without one it skips like the tree live tests.
    #[test]
    fn live_mysql_overview_reports_the_server() {
        if std::env::var_os("QUERYA_SKIP_MYSQL").is_some() {
            eprintln!("skip mysql overview live test (QUERYA_SKIP_MYSQL)");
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
            database: database.clone(),
            user,
            password: Some(password),
            id: None,
            ssl_mode: None,
        }) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip mysql overview live test: {e}");
                return;
            }
        };

        // #2109 CI review: the schema list reads information_schema.TABLES
        // — a database shows up only while it OWNS a table, and on a bare
        // container the connected database owns none. The tree live test
        // seeds a probe into the same database but drops it in its
        // teardown, so the old `!schemas.is_empty()` assert raced that
        // seed and failed whenever this test ran after it. Seed a probe
        // of this test's own — the assertion is order-independent now.
        session
            .with_pool(|pool| {
                runtime::block_on(async {
                    sqlx::query(
                        "CREATE TABLE IF NOT EXISTS querya_overview_probe (
                            id INT NOT NULL PRIMARY KEY
                        )",
                    )
                    .execute(pool)
                    .await?;
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(mysql_err)
            })
            .expect("seed overview probe");

        let overview = fetch_overview(&session).expect("overview");
        assert!(!overview.version.is_empty(), "version empty");
        assert!(
            overview.schemas.iter().any(|s| s.name == database),
            "the connected database is missing from the schema list: {:?}",
            overview.schemas.iter().map(|s| &s.name).collect::<Vec<_>>()
        );
        assert!(
            overview.max_connections > 0,
            "max_connections: {}",
            overview.max_connections
        );
        // #2109 review: field pins that survive a fresh container — the
        // overview used to be asserted on 3 of its ~19 fields, so a decode
        // regression in any other field went unnoticed. Every pin below is
        // true of any running MySQL regardless of the seed.
        assert!(
            overview.threads_connected >= 1,
            "threads_connected: {} (the session's own connection must count)",
            overview.threads_connected
        );
        assert!(
            overview.max_used_connections >= overview.threads_connected,
            "max_used_connections {} < threads_connected {}",
            overview.max_used_connections,
            overview.threads_connected
        );
        assert!(
            overview.innodb_buffer_pool_size > 0,
            "innodb_buffer_pool_size: {}",
            overview.innodb_buffer_pool_size
        );
        assert!(
            !overview.character_set_server.is_empty(),
            "character_set_server empty"
        );
        assert!(!overview.datadir.is_empty(), "datadir empty");

        session
            .with_pool(|pool| {
                runtime::block_on(async {
                    sqlx::query("DROP TABLE IF EXISTS querya_overview_probe")
                        .execute(pool)
                        .await?;
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(mysql_err)
            })
            .expect("drop overview probe");
    }
}
