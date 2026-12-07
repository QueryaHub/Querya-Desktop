//! Canonical SSL-mode vocabulary for the connection form (#2020).
//!
//! The UI/profile persist the small canonical set `"prefer" | "require" |
//! "disable"`; sqlx's per-driver enums use different spellings
//! (`Prefer`/`Preferred`, `Require`/`Required`, `Disable`/`Disabled`). This
//! module is the single mapping both drivers go through — the plumbing the
//! security review asked for, with no live server involved.

use sqlx::mysql::MySqlSslMode;
use sqlx::postgres::PgSslMode;

/// Map a canonical mode to Postgres' enum; unknown values are rejected with
/// the offending token so the InvalidConfig error names it.
pub fn pg_ssl_mode(raw: &str) -> Result<PgSslMode, String> {
    Ok(match raw.trim().to_ascii_lowercase().as_str() {
        "" | "prefer" => PgSslMode::Prefer,
        "require" => PgSslMode::Require,
        "disable" => PgSslMode::Disable,
        other => return Err(format!("unknown ssl mode: {other}")),
    })
}

/// Map a canonical mode to MySQL's enum (same vocabulary, sqlx spellings).
pub fn mysql_ssl_mode(raw: &str) -> Result<MySqlSslMode, String> {
    Ok(match raw.trim().to_ascii_lowercase().as_str() {
        "" | "prefer" => MySqlSslMode::Preferred,
        "require" => MySqlSslMode::Required,
        "disable" => MySqlSslMode::Disabled,
        other => return Err(format!("unknown ssl mode: {other}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_modes_map_per_driver() {
        // sqlx's SSL enums derive Debug/Clone/Copy/Default but not PartialEq.
        assert!(matches!(pg_ssl_mode("prefer"), Ok(PgSslMode::Prefer)));
        assert!(matches!(pg_ssl_mode("require"), Ok(PgSslMode::Require)));
        assert!(matches!(pg_ssl_mode("disable"), Ok(PgSslMode::Disable)));
        assert!(matches!(pg_ssl_mode(""), Ok(PgSslMode::Prefer))); // empty = default
        assert!(matches!(pg_ssl_mode(" Require "), Ok(PgSslMode::Require)));

        assert!(matches!(mysql_ssl_mode("prefer"), Ok(MySqlSslMode::Preferred)));
        assert!(matches!(mysql_ssl_mode("require"), Ok(MySqlSslMode::Required)));
        assert!(matches!(mysql_ssl_mode("disable"), Ok(MySqlSslMode::Disabled)));
        assert!(matches!(mysql_ssl_mode(""), Ok(MySqlSslMode::Preferred)));
    }

    #[test]
    fn unknown_modes_are_rejected_with_the_token() {
        assert!(matches!(
            pg_ssl_mode("verify-full"),
            Err(ref m) if m == "unknown ssl mode: verify-full"
        ));
        assert!(matches!(
            mysql_ssl_mode("tls?"),
            Err(ref m) if m == "unknown ssl mode: tls?"
        ));
    }
}