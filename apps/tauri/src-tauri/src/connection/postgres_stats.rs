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

/// #2109 — port of `formatPgSetting` (pg_setting_format.dart:4-28): a
/// `pg_settings` value with its `unit` spelled out — `shared_buffers`'
/// raw `4096` of unit `8kB` renders as "32 MB", `work_mem`'s `4096` of
/// `kB` as "4 MB". A non-numeric setting or an empty/missing unit comes
/// back untouched; an unknown unit appends it like Flutter's
/// `'$setting $unit'` form.
fn format_pg_setting(setting: &str, unit: Option<&str>) -> String {
    let unit = unit.filter(|u| !u.is_empty());
    let Ok(n) = setting.trim().parse::<i64>() else {
        return setting.to_owned();
    };
    let Some(unit) = unit else {
        return setting.to_owned();
    };
    let bytes: i64 = match unit {
        "B" => n,
        "kB" => n * 1024,
        "8kB" => n * 8 * 1024,
        "MB" => n * 1024 * 1024,
        "GB" => n * 1024 * 1024 * 1024,
        _ => return format!("{setting} {unit}"),
    };
    const STEPS: [(i64, &str); 4] = [
        (1024 * 1024 * 1024 * 1024, "TB"),
        (1024 * 1024 * 1024, "GB"),
        (1024 * 1024, "MB"),
        (1024, "kB"),
    ];
    for (size, label) in STEPS {
        if bytes >= size {
            let v = bytes as f64 / size as f64;
            // Flutter prints whole numbers bare, fractions at one decimal.
            if v.fract() == 0.0 {
                return format!("{} {label}", v as i64);
            }
            return format!("{:.1} {label}", v);
        }
    }
    format!("{bytes} B")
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

            // #2109 review — postgres_connection.dart:747-756 parity:
            // `lower(name)` because the setting is called "TimeZone",
            // which a plain list of lower-case names never matched, and
            // `unit` because the memory settings only render formatted
            // through it (formatPgSetting below).
            let setting_rows = sqlx::query(
                "SELECT lower(name) AS name, setting, unit FROM pg_settings
                 WHERE lower(name) IN ('max_connections', 'shared_buffers',
                               'work_mem', 'effective_cache_size',
                               'data_directory', 'listen_addresses',
                               'server_encoding', 'timezone')",
            )
            .fetch_all(&pool)
            .await
            .map_err(pg_err)?;
            let mut settings: HashMap<String, String> = HashMap::new();
            let mut units: HashMap<String, String> = HashMap::new();
            for row in setting_rows {
                settings.insert(
                    row.get::<String, _>("name"),
                    row.get::<String, _>("setting"),
                );
                if let Some(unit) = row.get::<Option<String>, _>("unit") {
                    units.insert(row.get::<String, _>("name"), unit);
                }
            }
            let setting = |key: &str| settings.get(key).cloned().unwrap_or_default();
            // #2109 review — the three memory settings render like
            // Flutter's Server Settings card (postgres_stats_view.dart:534-540):
            // formatPgSetting over setting + unit.
            let setting_fmt = |key: &str| {
                format_pg_setting(
                    &setting(key),
                    units.get(key).map(String::as_str),
                )
            };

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
                // #2109 review — the Databases table lists user databases
                // only; the template databases never show up as rows. Flutter
                // SPLITS the two predicates: its own stats query uses
                // `datname NOT LIKE 'template%'` (postgres_connection.dart:780)
                // while listDatabases — the tree — uses `datistemplate = false`
                // (postgres_connection.dart:508), so a non-template database
                // named `template_*` is browsable yet missing from the stats
                // table. The TREE's predicate wins here: `NOT d.datistemplate`
                // keeps stats and tree on one database list.
                "SELECT d.datname AS name,
                        pg_database_size(d.oid) AS size_bytes,
                        s.numbackends, s.xact_commit, s.xact_rollback,
                        s.blks_read, s.blks_hit,
                        s.tup_returned, s.tup_fetched, s.tup_inserted,
                        s.tup_updated, s.tup_deleted
                 FROM pg_database d
                 JOIN pg_stat_database s ON s.datid = d.oid
                 WHERE NOT d.datistemplate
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
                shared_buffers: setting_fmt("shared_buffers"),
                work_mem: setting_fmt("work_mem"),
                effective_cache_size: setting_fmt("effective_cache_size"),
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

    /// #2109 review: the pg_setting_format.dart:4-28 port — the vectors
    /// are the ones the Flutter card renders (32 MB / 4 MB / 4 GB).
    #[test]
    fn format_pg_setting_spells_out_units() {
        assert_eq!(format_pg_setting("4096", Some("8kB")), "32 MB");
        assert_eq!(format_pg_setting("4096", Some("kB")), "4 MB");
        assert_eq!(format_pg_setting("524288", Some("8kB")), "4 GB");
        assert_eq!(format_pg_setting("1536", Some("kB")), "1.5 MB");
        assert_eq!(format_pg_setting("4096", Some("B")), "4 kB");
        assert_eq!(format_pg_setting("5", Some("s")), "5 s");
        // No unit / empty unit / non-numeric → the raw setting.
        assert_eq!(format_pg_setting("4096", None), "4096");
        assert_eq!(format_pg_setting("4096", Some("")), "4096");
        assert_eq!(format_pg_setting("*", Some("kB")), "*");
    }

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
        // #2109 review: 'TimeZone' (capital Z) matched the lower(name)
        // query — the row used to render empty.
        assert!(!overview.timezone.is_empty(), "timezone empty");
        // #2109 review: the memory settings render through the unit, not
        // as raw pg_settings counts.
        assert!(
            overview.shared_buffers.contains(' '),
            "shared_buffers unformatted: {}",
            overview.shared_buffers
        );
    }
}
