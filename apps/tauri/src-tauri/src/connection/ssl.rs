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
use std::fmt;
use std::str::FromStr;

/// The canonical SSL-mode vocabulary as a type (#2708 #7) — the five-value
/// set the profile gate validates, so the driver mappings below are
/// compile-time exhaustive instead of runtime string matches. The DB column
/// stays TEXT: the wire/persist form is the kebab-case token (`Display` /
/// `FromStr` / serde).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SslMode {
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
    Disable,
}

impl SslMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Prefer => "prefer",
            Self::Require => "require",
            Self::VerifyCa => "verify-ca",
            Self::VerifyFull => "verify-full",
            Self::Disable => "disable",
        }
    }
}

impl fmt::Display for SslMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for SslMode {
    type Err = String;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        let token = raw.trim().to_ascii_lowercase();
        match token.as_str() {
            // Empty counts as the driver default (the mappers' "" branch).
            "" | "prefer" => Ok(Self::Prefer),
            "require" => Ok(Self::Require),
            "verify-ca" => Ok(Self::VerifyCa),
            "verify-full" => Ok(Self::VerifyFull),
            "disable" => Ok(Self::Disable),
            other => Err(format!("unknown ssl mode: {other}")),
        }
    }
}

/// Validate (and normalize) a canonical mode token BEFORE it lands in the
/// profile — the command layer persists before the driver maps, so an
/// unvalidatable mode must not reach the store (#2020 review).
pub fn check_canonical(raw: &str) -> Result<SslMode, String> {
    SslMode::from_str(raw)
}

/// Map a canonical mode to Postgres' enum.
///
/// The vocabulary extends past the three common modes (#2020 review):
/// `require` encrypts but does not authenticate, so `verify-ca` /
/// `verify-full` exist for users who need peer authentication.
pub fn pg_ssl_mode(mode: SslMode) -> PgSslMode {
    match mode {
        SslMode::Prefer => PgSslMode::Prefer,
        SslMode::Require => PgSslMode::Require,
        SslMode::VerifyCa => PgSslMode::VerifyCa,
        SslMode::VerifyFull => PgSslMode::VerifyFull,
        SslMode::Disable => PgSslMode::Disable,
    }
}

/// Map a canonical mode to MySQL's enum (same vocabulary, sqlx spellings).
/// MySQL has no `VerifyFull` — its `VerifyIdentity` (CA + server identity)
/// is the counterpart, so canonical `verify-full` maps there.
pub fn mysql_ssl_mode(mode: SslMode) -> MySqlSslMode {
    match mode {
        SslMode::Prefer => MySqlSslMode::Preferred,
        SslMode::Require => MySqlSslMode::Required,
        SslMode::VerifyCa => MySqlSslMode::VerifyCa,
        SslMode::VerifyFull => MySqlSslMode::VerifyIdentity,
        SslMode::Disable => MySqlSslMode::Disabled,
    }
}

/// Session-layer TLS for the boolean-TLS drivers — redis (`rediss://`) and
/// mongo (the `tls` client option) (#2415). They have no per-mode
/// vocabulary, so every canonical mode except `disable` raises TLS with
/// the system trust store; `verify-ca`/`verify-full` land on the same
/// secure channel as `require` (shortcut: no custom CA plumbing, upgrade
/// when a profile ever carries a CA path). Absent input keeps the driver
/// default — the caller maps `None`/`""` to it, never `false`.
pub fn session_tls(mode: SslMode) -> bool {
    !matches!(mode, SslMode::Disable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_tls_raises_every_mode_but_disable() {
        for mode in [
            SslMode::Prefer,
            SslMode::Require,
            SslMode::VerifyCa,
            SslMode::VerifyFull,
        ] {
            assert!(session_tls(mode), "{mode} must raise TLS");
        }
        assert!(!session_tls(SslMode::Disable));
    }

    #[test]
    fn from_str_trims_and_lowercases_like_the_old_validator() {
        assert_eq!(SslMode::from_str(" Require "), Ok(SslMode::Require));
        assert_eq!(SslMode::from_str(" DISABLE "), Ok(SslMode::Disable));
        assert_eq!(SslMode::from_str(""), Ok(SslMode::Prefer));
        assert_eq!(SslMode::Require.to_string(), "require");
    }

    #[test]
    fn canonical_modes_map_per_driver() {
        // sqlx's SSL enums derive Debug/Clone/Copy/Default but not PartialEq.
        assert!(matches!(pg_ssl_mode(SslMode::Prefer), PgSslMode::Prefer));
        assert!(matches!(pg_ssl_mode(SslMode::Require), PgSslMode::Require));
        assert!(matches!(
            pg_ssl_mode(SslMode::VerifyCa),
            PgSslMode::VerifyCa
        ));
        assert!(matches!(
            pg_ssl_mode(SslMode::VerifyFull),
            PgSslMode::VerifyFull
        ));
        assert!(matches!(pg_ssl_mode(SslMode::Disable), PgSslMode::Disable));

        assert!(matches!(
            mysql_ssl_mode(SslMode::Prefer),
            MySqlSslMode::Preferred
        ));
        assert!(matches!(
            mysql_ssl_mode(SslMode::Require),
            MySqlSslMode::Required
        ));
        assert!(matches!(
            mysql_ssl_mode(SslMode::VerifyCa),
            MySqlSslMode::VerifyCa
        ));
        // MySQL's counterpart of verify-full is VerifyIdentity.
        assert!(matches!(
            mysql_ssl_mode(SslMode::VerifyFull),
            MySqlSslMode::VerifyIdentity
        ));
        assert!(matches!(
            mysql_ssl_mode(SslMode::Disable),
            MySqlSslMode::Disabled
        ));
    }

    #[test]
    fn unknown_modes_are_rejected_with_the_token() {
        assert_eq!(
            SslMode::from_str("tls?"),
            Err("unknown ssl mode: tls?".to_owned())
        );
        // The canonical vocabulary has no `verify-identity` token — mysql's
        // own spelling is reachable through canonical `verify-full`.
        assert_eq!(
            SslMode::from_str("verify-identity"),
            Err("unknown ssl mode: verify-identity".to_owned())
        );
    }
}
