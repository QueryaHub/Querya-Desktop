use super::id::{ConnectionId, DriverKind};
use serde::Serialize;
use sqlx::Error as SqlxError;
use std::fmt;

/// Budget for the #2698 recovery probe — mirrors the pool's 8s acquire
/// budget, so a black-hole server cannot make the error path outlive the
/// failure it is explaining (security review).
const PROBE_BUDGET: std::time::Duration = std::time::Duration::from_secs(8);

/// #2698: sqlx's pool retries refused connects until the acquire budget
/// expires and then surfaces a bare `PoolTimedOut` — the real cause
/// (refused, DNS, auth) is swallowed. Probe once with a direct connect to
/// recover it: the probe's error becomes the driver body, and a SUCCESSFUL
/// probe means the server is alive and the pool itself is the bottleneck.
pub(crate) async fn pool_error<C, Fut>(
    driver: DriverKind,
    e: SqlxError,
    probe: impl FnOnce() -> Fut,
) -> ConnectionError
where
    Fut: std::future::Future<Output = Result<C, SqlxError>>,
{
    match e {
        SqlxError::PoolTimedOut => {
            match tokio::time::timeout(PROBE_BUDGET, probe()).await {
                Ok(Ok(_)) => ConnectionError::driver(
                    driver,
                    "server is reachable, but the pool opened no connection in time",
                ),
                Ok(Err(cause)) => ConnectionError::driver(driver, cause.to_string()),
                Err(_) => ConnectionError::driver(
                    driver,
                    "server timed out — no response within 8s",
                ),
            }
        }
        other => ConnectionError::driver(driver, other.to_string()),
    }
}

/// Typed connection failures exposed over Tauri IPC.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConnectionError {
    NotFound {
        id: ConnectionId,
    },
    AlreadyConnected {
        id: ConnectionId,
    },
    Disconnected {
        id: ConnectionId,
    },
    InvalidConfig {
        message: String,
    },
    UnsupportedDriver {
        driver: DriverKind,
    },
    Io {
        message: String,
    },
    Driver {
        driver: DriverKind,
        message: String,
    },
    /// sqlparser / product SQL guard refusal (typed `rule` for UI branching).
    SqlGuard {
        rule: super::sql_guard::SqlGuardRule,
        message: String,
    },
    /// Mongo guard refusal (typed `rule` mirroring `SqlGuardRule`, #2708).
    MongoGuard {
        rule: super::mongo::MongoGuardRule,
        message: String,
    },
    /// Dangerous DML/DDL needs an explicit UI confirm flag before execute.
    NeedsConfirmation {
        #[serde(rename = "danger")]
        kind: super::sql_guard::DangerousSqlKind,
        message: String,
    },
}

impl ConnectionError {
    pub fn invalid_config(message: impl Into<String>) -> Self {
        Self::InvalidConfig {
            message: message.into(),
        }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::Io {
            message: message.into(),
        }
    }

    pub fn driver(driver: DriverKind, message: impl Into<String>) -> Self {
        Self::Driver {
            driver,
            message: message.into(),
        }
    }

    pub fn sql_guard(rule: super::sql_guard::SqlGuardRule, message: impl Into<String>) -> Self {
        Self::SqlGuard {
            rule,
            message: message.into(),
        }
    }

    pub fn mongo_guard(rule: super::mongo::MongoGuardRule, message: impl Into<String>) -> Self {
        Self::MongoGuard {
            rule,
            message: message.into(),
        }
    }

    pub fn needs_confirmation(
        kind: super::sql_guard::DangerousSqlKind,
        message: impl Into<String>,
    ) -> Self {
        Self::NeedsConfirmation {
            kind,
            message: message.into(),
        }
    }
}

impl fmt::Display for ConnectionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound { id } => write!(f, "connection not found: {id}"),
            Self::AlreadyConnected { id } => write!(f, "already connected: {id}"),
            Self::Disconnected { id } => write!(f, "connection closed: {id}"),
            Self::InvalidConfig { message } => write!(f, "invalid config: {message}"),
            Self::UnsupportedDriver { driver } => {
                write!(f, "unsupported driver: {driver}")
            }
            Self::Io { message } => write!(f, "io error: {message}"),
            Self::Driver { driver, message } => {
                write!(f, "{driver} error: {message}")
            }
            Self::SqlGuard { rule, message } => {
                write!(f, "sql guard ({}): {message}", rule.as_str())
            }
            Self::MongoGuard { rule, message } => {
                write!(f, "mongo guard ({}): {message}", rule.as_str())
            }
            Self::NeedsConfirmation { kind, message } => {
                write!(f, "needs confirmation ({}): {message}", kind.as_str())
            }
        }
    }
}

impl std::error::Error for ConnectionError {}

impl From<rusqlite::Error> for ConnectionError {
    fn from(value: rusqlite::Error) -> Self {
        Self::driver(DriverKind::Sqlite, value.to_string())
    }
}

/// IPC-friendly result alias.
pub type ConnectionResult<T> = Result<T, ConnectionError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_and_serde_not_found() {
        let err = ConnectionError::NotFound {
            id: ConnectionId::from("c1"),
        };
        assert_eq!(err.to_string(), "connection not found: c1");
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["kind"], "not_found");
        assert_eq!(json["id"], "c1");
    }

    #[test]
    fn display_driver() {
        let err = ConnectionError::driver(DriverKind::Sqlite, "no such table");
        assert_eq!(err.to_string(), "sqlite error: no such table");
    }

    #[test]
    fn from_rusqlite() {
        let err: ConnectionError = rusqlite::Error::InvalidQuery.into();
        assert!(matches!(
            err,
            ConnectionError::Driver {
                driver: DriverKind::Sqlite,
                ..
            }
        ));
    }

    /// #2698: a bare `PoolTimedOut` must NOT reach the UI — the direct
    /// probe recovers the swallowed cause (here: connection refused).
    #[test]
    fn pool_error_recovers_probe_cause() {
        let err = crate::connection::runtime::block_on(pool_error(
            DriverKind::Postgres,
            SqlxError::PoolTimedOut,
            || async {
                Err::<(), _>(SqlxError::Io(std::io::Error::new(
                    std::io::ErrorKind::ConnectionRefused,
                    "Connection refused (os error 111)",
                )))
            },
        ));
        match err {
            ConnectionError::Driver { message, .. } => {
                assert!(message.contains("Connection refused"), "{message}");
            }
            other => panic!("{other:?}"),
        }
    }

    /// A probe that SUCCEEDS means the server is alive — the pool itself is
    /// the bottleneck, and the body must say so instead of "refused".
    #[test]
    fn pool_error_probe_success_names_the_pool() {
        let err = crate::connection::runtime::block_on(pool_error(
            DriverKind::Mysql,
            SqlxError::PoolTimedOut,
            || async { Ok::<(), SqlxError>(()) },
        ));
        match err {
            ConnectionError::Driver { message, .. } => {
                assert!(message.contains("reachable"), "{message}");
            }
            other => panic!("{other:?}"),
        }
    }

    /// A black-hole probe must not outlive the budget — elapsed maps to the
    /// timeout phrase instead of hanging the error path (security review).
    #[test]
    fn pool_error_probe_elapsed_maps_to_timeout() {
        let err = crate::connection::runtime::block_on(pool_error(
            DriverKind::Postgres,
            SqlxError::PoolTimedOut,
            std::future::pending::<Result<(), SqlxError>>,
        ));
        match err {
            ConnectionError::Driver { message, .. } => {
                assert!(message.contains("timed out"), "{message}");
            }
            other => panic!("{other:?}"),
        }
    }

    /// Non-pool errors pass through untouched.
    #[test]
    fn pool_error_passes_through() {
        let err = crate::connection::runtime::block_on(pool_error(
            DriverKind::Postgres,
            SqlxError::PoolClosed,
            || async { Ok::<(), SqlxError>(()) },
        ));
        match err {
            ConnectionError::Driver { message, .. } => {
                assert!(message.contains("closed pool"), "{message}");
            }
            other => panic!("{other:?}"),
        }
    }
}
