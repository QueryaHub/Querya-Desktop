use rusqlite::types::{FromSql, FromSqlError, FromSqlResult, ToSql, ToSqlOutput, ValueRef};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;
use std::str::FromStr;
use uuid::Uuid;

/// Opaque live-connection handle shared across IPC and drivers.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ConnectionId(String);

impl ConnectionId {
    pub fn new() -> Self {
        Self(Uuid::new_v4().to_string())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Default for ConnectionId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for ConnectionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<String> for ConnectionId {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for ConnectionId {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

/// Driver family wired (or stubbed) in this crate, plus the extension
/// contributed drivers (#2375).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DriverKind {
    Sqlite,
    Postgres,
    Mysql,
    Redis,
    Mongo,
    /// An extension-contributed driver — the payload is the driver id the
    /// manifest contributes (`contributions.drivers[].driverId`), e.g.
    /// "clickhouse". The wire and the column text are the driver id ITSELF
    /// (custom impls below): a saved extension connection reads exactly like
    /// the flutter `ConnectionRow.driver` text, and the TS payload stays a
    /// one-word driver.
    Extension(String),
}

/// The wire form is the bare driver text — not a tagged variant — so
/// `Extension("clickhouse")` serialises as `"clickhouse"`.
impl Serialize for DriverKind {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for DriverKind {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = <String as Deserialize>::deserialize(deserializer)?;
        Self::from_str(&raw).map_err(serde::de::Error::custom)
    }
}

impl DriverKind {
    /// The driver text — extension drivers yield their driver id.
    pub fn as_str(&self) -> &str {
        match self {
            Self::Sqlite => "sqlite",
            Self::Postgres => "postgres",
            Self::Mysql => "mysql",
            Self::Redis => "redis",
            Self::Mongo => "mongo",
            Self::Extension(id) => id,
        }
    }
}

impl fmt::Display for DriverKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for DriverKind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "sqlite" => Ok(Self::Sqlite),
            "postgres" => Ok(Self::Postgres),
            "mysql" => Ok(Self::Mysql),
            "redis" => Ok(Self::Redis),
            // "mongodb" is the legacy row spelling; the wire value is "mongo".
            "mongo" | "mongodb" => Ok(Self::Mongo),
            // Any other text is an extension contributed driver id (#2375):
            // the driver session resolves it against the installed manifests
            // ("no installed extension contributes driver …" when absent).
            // The empty string stays an error — no manifest can serve it.
            other if !other.is_empty() => Ok(Self::Extension(other.to_owned())),
            other => Err(format!("unknown driver: {other}")),
        }
    }
}

impl FromSql for DriverKind {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        let raw = <String as FromSql>::column_result(value)?;
        Self::from_str(&raw).map_err(|e| FromSqlError::Other(Box::new(std::io::Error::other(e))))
    }
}

impl ToSql for DriverKind {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::from(self.as_str()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_id_round_trips_json() {
        let id = ConnectionId::from("abc-123");
        let json = serde_json::to_string(&id).unwrap();
        assert_eq!(json, "\"abc-123\"");
        let back: ConnectionId = serde_json::from_str(&json).unwrap();
        assert_eq!(back, id);
    }

    #[test]
    fn driver_kind_serde() {
        let json = serde_json::to_string(&DriverKind::Sqlite).unwrap();
        assert_eq!(json, "\"sqlite\"");
    }

    /// #2375: an extension driver rides the wire as its BARE driver id —
    /// never a tagged variant — so a saved connection reads exactly like
    /// the flutter ConnectionRow.driver text.
    #[test]
    fn extension_drivers_serialize_as_bare_driver_ids() {
        let kind = DriverKind::from_str("clickhouse").unwrap();
        assert_eq!(kind, DriverKind::Extension("clickhouse".into()));
        let json = serde_json::to_string(&kind).unwrap();
        assert_eq!(json, "\"clickhouse\"");
        let back: DriverKind = serde_json::from_str(&json).unwrap();
        assert_eq!(back, kind);
        assert_eq!(kind.as_str(), "clickhouse");
    }

    #[test]
    fn from_str_falls_through_to_the_extension_variant() {
        // The five built-ins keep their typed spellings …
        assert_eq!(
            DriverKind::from_str("postgres").unwrap(),
            DriverKind::Postgres
        );
        assert_eq!(DriverKind::from_str("mongodb").unwrap(), DriverKind::Mongo);
        // … any other non-empty text is a driver id the registry resolves
        // (or refuses with "no installed extension contributes …").
        assert_eq!(
            DriverKind::from_str("mysql8-legacy").unwrap(),
            DriverKind::Extension("mysql8-legacy".into())
        );
        // The empty string stays an error — no manifest serves it.
        assert!(DriverKind::from_str("").is_err());
        assert!(DriverKind::from_str("   ").is_err());
    }
}
