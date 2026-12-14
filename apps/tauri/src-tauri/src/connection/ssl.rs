//! Canonical SSL-mode vocabulary for the connection form (#2020).
//!
//! The UI/profile persist the canonical set `"prefer" | "require" |
//! "verify-ca" | "verify-full" | "disable"`; sqlx's per-driver enums use
//! different spellings
//! (`Prefer`/`Preferred`, `Require`/`Required`, `Disable`/`Disabled`). This
//! module is the single mapping both drivers go through — the plumbing the
//! security review asked for, with no live server involved.

use sqlx::mysql::MySqlSslMode;
use sqlx::postgres::PgSslMode;

/// The canonical vocabulary, single source (#2020 review): the persist-time
/// gate and both driver mappers read from here so they cannot drift.
const CANONICAL_SSL_MODES: &[&str] = &["prefer", "require", "verify-ca", "verify-full", "disable"];

/// Validate (and normalize) a canonical mode token BEFORE it lands in the
/// profile — the command layer persists before the driver maps, so an
/// unvalidatable mode must not reach the store (#2020 review). Returns the
/// canonical (trimmed, lowercased) token; empty counts as absent.
pub fn check_canonical(raw: &str) -> Result<String, String> {
    let token = raw.trim().to_ascii_lowercase();
    if token.is_empty() || CANONICAL_SSL_MODES.contains(&token.as_str()) {
        Ok(token)
    } else {
        Err(format!("unknown ssl mode: {token}"))
    }
}

/// Map a canonical mode to Postgres' enum; unknown values are rejected with
/// the offending token so the InvalidConfig error names it.
///
/// The vocabulary extends past the three common modes (#2020 review):
/// `require` encrypts but does not authenticate, so `verify-ca` /
/// `verify-full` exist for users who need peer authentication.
pub fn pg_ssl_mode(raw: &str) -> Result<PgSslMode, String> {
    Ok(match raw.trim().to_ascii_lowercase().as_str() {
        "" | "prefer" => PgSslMode::Prefer,
        "require" => PgSslMode::Require,
        "verify-ca" => PgSslMode::VerifyCa,
        "verify-full" => PgSslMode::VerifyFull,
        "disable" => PgSslMode::Disable,
        other => return Err(format!("unknown ssl mode: {other}")),
    })
}

/// Map a canonical mode to MySQL's enum (same vocabulary, sqlx spellings).
/// MySQL has no `VerifyFull` — its `VerifyIdentity` (CA + server identity)
/// is the counterpart, so canonical `verify-full` maps there.
pub fn mysql_ssl_mode(raw: &str) -> Result<MySqlSslMode, String> {
    Ok(match raw.trim().to_ascii_lowercase().as_str() {
        "" | "prefer" => MySqlSslMode::Preferred,
        "require" => MySqlSslMode::Required,
        "verify-ca" => MySqlSslMode::VerifyCa,
        "verify-full" => MySqlSslMode::VerifyIdentity,
        "disable" => MySqlSslMode::Disabled,
        other => return Err(format!("unknown ssl mode: {other}")),
    })
}

/// Session-layer TLS for the boolean-TLS drivers — redis (`rediss://`) and
/// mongo (the `tls` client option) (#2415). They have no per-mode
/// vocabulary, so every canonical mode except `disable` raises TLS with
/// the system trust store; `verify-ca`/`verify-full` land on the same
/// secure channel as `require` (shortcut: no custom CA plumbing, upgrade
/// when a profile ever carries a CA path). Absent input keeps the driver
/// default — the caller maps `None`/`""` to it, never `false`.
pub fn session_tls(raw: &str) -> bool {
    !raw.trim().eq_ignore_ascii_case("disable")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_tls_raises_every_mode_but_disable() {
        for mode in ["prefer", "require", "verify-ca", "verify-full"] {
            assert!(session_tls(mode), "{mode} must raise TLS");
        }
        assert!(!session_tls("disable"));
        // Whitespace/casing normalize like the other mappers.
        assert!(session_tls(" Require "));
        assert!(!session_tls(" DISABLE "));
    }

    #[test]
    fn canonical_modes_map_per_driver() {
        // sqlx's SSL enums derive Debug/Clone/Copy/Default but not PartialEq.
        assert!(matches!(pg_ssl_mode("prefer"), Ok(PgSslMode::Prefer)));
        assert!(matches!(pg_ssl_mode("require"), Ok(PgSslMode::Require)));
        assert!(matches!(pg_ssl_mode("verify-ca"), Ok(PgSslMode::VerifyCa)));
        assert!(matches!(
            pg_ssl_mode("verify-full"),
            Ok(PgSslMode::VerifyFull)
        ));
        assert!(matches!(pg_ssl_mode("disable"), Ok(PgSslMode::Disable)));
        assert!(matches!(pg_ssl_mode(""), Ok(PgSslMode::Prefer))); // empty = default
        assert!(matches!(pg_ssl_mode(" Require "), Ok(PgSslMode::Require)));

        assert!(matches!(
            mysql_ssl_mode("prefer"),
            Ok(MySqlSslMode::Preferred)
        ));
        assert!(matches!(
            mysql_ssl_mode("require"),
            Ok(MySqlSslMode::Required)
        ));
        assert!(matches!(
            mysql_ssl_mode("verify-ca"),
            Ok(MySqlSslMode::VerifyCa)
        ));
        // MySQL's counterpart of verify-full is VerifyIdentity.
        assert!(matches!(
            mysql_ssl_mode("verify-full"),
            Ok(MySqlSslMode::VerifyIdentity)
        ));
        assert!(matches!(
            mysql_ssl_mode("disable"),
            Ok(MySqlSslMode::Disabled)
        ));
        assert!(matches!(mysql_ssl_mode(""), Ok(MySqlSslMode::Preferred)));
    }

    #[test]
    fn unknown_modes_are_rejected_with_the_token() {
        assert!(matches!(
            pg_ssl_mode("tls?"),
            Err(ref m) if m == "unknown ssl mode: tls?"
        ));
        // The canonical vocabulary has no `verify-identity` token — mysql's
        // own spelling is reachable through canonical `verify-full`.
        assert!(matches!(
            mysql_ssl_mode("verify-identity"),
            Err(ref m) if m == "unknown ssl mode: verify-identity"
        ));
    }
}
