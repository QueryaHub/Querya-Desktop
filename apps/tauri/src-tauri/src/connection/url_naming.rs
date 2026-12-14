//! #2101: canonical connection names — the Flutter
//! `connection_default_name.dart` (#1257) + `connection_url_parser.dart`
//! URL naming port.
//!
//! With a URI the name comes from the URI's host and port, not from the
//! form's host field (which a URI overrides): `Redis: cache.example.com:6380`.
//! The port is the URI's, else the driver's default; a `+srv` URI has none.
//! A URI without a host (malformed, half-pasted) gives `Redis (URI)`.
//! Without a URI the name is the form's fields format:
//! `PostgreSQL localhost:5432/app`.
//!
//! String surgery on purpose — the same spirit as [`super::url_sanitize`]:
//! the scheme stays whatever the user typed and a half-pasted URL still
//! names instead of failing here; the driver's own parser owns the rest at
//! connect time.

use super::id::DriverKind;

/// Type label per driver — the Flutter `typeName` mapping
/// (connection_url_parser.dart `_connectionName`).
pub fn type_label(driver: &DriverKind) -> &'static str {
    match driver {
        DriverKind::Sqlite => "SQLite",
        DriverKind::Postgres => "PostgreSQL",
        DriverKind::Mysql => "MySQL",
        DriverKind::Redis => "Redis",
        DriverKind::Mongo => "MongoDB",
        DriverKind::Extension(_) => "Connection",
    }
}

/// The port an URI-less connection is named after — the Flutter
/// `defaultPort` table (connection_url_parser.dart `_buildConnectionRow`).
pub fn default_port(driver: &DriverKind) -> Option<u16> {
    match driver {
        DriverKind::Postgres => Some(5432),
        DriverKind::Mysql => Some(3306),
        DriverKind::Redis => Some(6379),
        DriverKind::Mongo => Some(27017),
        // SQLite names after its file, and extension drivers carry no
        // built-in port table.
        DriverKind::Sqlite | DriverKind::Extension(_) => None,
    }
}

/// A pasted URL's scheme + host + port — the #1257 naming inputs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PastedUrl {
    pub scheme: String,
    pub host: String,
    pub port: Option<u16>,
}

/// Split a pasted URL into scheme/host/port. The authority ends at the
/// first `/`, `?` or `#`; the userinfo ends at its LAST `@` (an escaped
/// password may contain `@`, #1315); a mongo host list reads as the FIRST
/// seed (#1309); an IPv6 host keeps its brackets. `None` when there is no
/// `://` — a bare host is not a URL.
pub fn parse_pasted_url(raw: &str) -> Option<PastedUrl> {
    let scheme_end = raw.find("://")?;
    let scheme = raw[..scheme_end].to_ascii_lowercase();
    let rest = &raw[scheme_end + "://".len()..];
    let delim = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..delim];
    let host_port = match authority.rfind('@') {
        Some(at) => &authority[at + 1..],
        None if is_suspicious_port(authority) => {
            // #1315: a raw `/` (or `?`/`#`) in the password pushed the real
            // `@` past the authority cut — the `:`-with-a-non-numeric-port
            // authority is Dart's Uri failure signature. Cut at the later
            // `@` instead so the host is the one the connection uses.
            let later = rest.rfind('@').filter(|at| *at > delim)?;
            let tail = &rest[later + 1..];
            let cut = tail.find(['/', '?', '#']).unwrap_or(tail.len());
            &tail[..cut]
        }
        None => authority,
    };
    // A mongo host list (`h1:27017,h2:27017`) names after the first seed.
    let seed = host_port.split(',').next().unwrap_or(host_port).trim();
    let (host, port) = split_host_port(seed);
    Some(PastedUrl { scheme, host, port })
}

/// True when the authority carries a `:` whose port is not all digits —
/// `u:p` of a swallowed userinfo, not a port.
fn is_suspicious_port(authority: &str) -> bool {
    matches!(
        authority.rsplit_once(':'),
        Some((_, port)) if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit())
    )
}

/// `(host, port)` of one authority seed: IPv6 brackets keep the host
/// bracketed (`[::1]` — the parser's `_connectionName` renders it so), a
/// non-numeric port means none.
fn split_host_port(seed: &str) -> (String, Option<u16>) {
    if let Some(close) = seed.find(']') {
        if seed.starts_with('[') {
            let host = &seed[..=close];
            let port = seed[close + 1..]
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok());
            return (host.to_owned(), port);
        }
    }
    match seed.rsplit_once(':') {
        Some((host, port))
            if !host.is_empty() && !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) =>
        {
            (host.to_owned(), port.parse::<u16>().ok())
        }
        _ => (seed.to_owned(), None),
    }
}

/// The name an unnamed server connection gets (#1257):
/// - `host` holding a pasted URL → `<Type>: <host>:<port>` — the URL's
///   host and port, else the driver's default port; `+srv` carries no
///   port; no host gives `<Type> (URI)`;
/// - a bare host → the form's fields format `<Type> <host>:<port>/<database>`.
pub fn default_connection_name(
    driver: &DriverKind,
    host: &str,
    port: u16,
    database: &str,
) -> String {
    let label = type_label(driver);
    if let Some(url) = parse_pasted_url(host) {
        return name_from_url(label, driver, &url);
    }
    let db = database.trim();
    let host = host.trim();
    if db.is_empty() {
        format!("{label} {host}:{port}")
    } else {
        format!("{label} {host}:{port}/{db}")
    }
}

fn name_from_url(label: &str, driver: &DriverKind, url: &PastedUrl) -> String {
    if url.host.is_empty() {
        return format!("{label} (URI)");
    }
    // A `+srv` scheme resolves its port through DNS — the name carries none.
    if url.scheme.ends_with("+srv") {
        return format!("{label}: {}", url.host);
    }
    // `PostgreSQL: [::1]:5432`, not `PostgreSQL: ::1:5432` — the parser's
    // bracket rule (connection_url_parser.dart `_connectionName`).
    let host = if url.host.contains(':') && !url.host.starts_with('[') {
        format!("[{}]", url.host)
    } else {
        url.host.clone()
    };
    match url.port.or_else(|| default_port(driver)) {
        Some(port) => format!("{label}: {host}:{port}"),
        None => format!("{label}: {host}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_names_follow_the_uri_host_and_port() {
        let cases: &[(DriverKind, &str, u16, &str, &str)] = &[
            (
                DriverKind::Postgres,
                "postgres://u:p@pg.example.com:5433/app",
                5432,
                "querya",
                "PostgreSQL: pg.example.com:5433",
            ),
            (
                DriverKind::Redis,
                "redis://:p@cache.example.com:6380",
                6379,
                "0",
                "Redis: cache.example.com:6380",
            ),
            (
                DriverKind::Mongo,
                "mongodb://u:p@mongo.example.com:27018/app",
                27017,
                "app",
                "MongoDB: mongo.example.com:27018",
            ),
            // No port in the URI → the driver's default port (#1257).
            (
                DriverKind::Mysql,
                "mysql://u@my.example.com/app",
                3306,
                "app",
                "MySQL: my.example.com:3306",
            ),
        ];
        for (driver, host, port, db, expected) in cases {
            assert_eq!(
                &default_connection_name(driver, host, *port, db),
                expected,
                "host {host}"
            );
        }
    }

    #[test]
    fn srv_urls_name_without_a_port() {
        assert_eq!(
            default_connection_name(
                &DriverKind::Mongo,
                "mongodb+srv://cluster0.example.com/app",
                27017,
                "app",
            ),
            "MongoDB: cluster0.example.com"
        );
    }

    #[test]
    fn a_hostless_uri_names_as_type_uri() {
        assert_eq!(
            default_connection_name(&DriverKind::Postgres, "postgres:///app", 5432, "app"),
            "PostgreSQL (URI)"
        );
        assert_eq!(
            default_connection_name(&DriverKind::Redis, "redis://", 6379, "0"),
            "Redis (URI)"
        );
    }

    #[test]
    fn a_multi_host_mongo_list_names_after_its_first_seed() {
        assert_eq!(
            default_connection_name(
                &DriverKind::Mongo,
                "mongodb://h1:27017,h2:27017/db?replicaSet=rs0",
                27017,
                "db",
            ),
            "MongoDB: h1:27017"
        );
    }

    #[test]
    fn a_raw_password_slash_recovers_the_real_host() {
        // #1315: the password carries a raw `/`, pushing the `@` past the
        // authority cut — the name must still point at the server.
        assert_eq!(
            default_connection_name(
                &DriverKind::Postgres,
                "postgres://u:p/ss@host.example.com/db",
                5432,
                "db",
            ),
            // No port in the URL → the driver's default port (#1257).
            "PostgreSQL: host.example.com:5432"
        );
    }

    #[test]
    fn an_ipv6_host_stays_bracketed() {
        assert_eq!(
            default_connection_name(
                &DriverKind::Postgres,
                "postgres://u@[::1]:5432/app",
                5432,
                "app",
            ),
            "PostgreSQL: [::1]:5432"
        );
    }

    #[test]
    fn a_bare_host_gets_the_fields_name() {
        assert_eq!(
            default_connection_name(&DriverKind::Postgres, "localhost", 5432, "querya"),
            "PostgreSQL localhost:5432/querya"
        );
        // No database → no slash segment.
        assert_eq!(
            default_connection_name(&DriverKind::Redis, "127.0.0.1", 6379, ""),
            "Redis 127.0.0.1:6379"
        );
    }

    #[test]
    fn parse_pasted_url_splits_scheme_host_port() {
        let parsed = parse_pasted_url("postgresql://u:p@pg.example.com:5433/app").expect("url");
        assert_eq!(parsed.scheme, "postgresql");
        assert_eq!(parsed.host, "pg.example.com");
        assert_eq!(parsed.port, Some(5433));
        // A bare host is not a URL — the caller falls to the fields name.
        assert!(parse_pasted_url("db.example.com").is_none());
        // A host with no port parses to None, not a failure.
        let parsed = parse_pasted_url("mysql://my.example.com/app").expect("url");
        assert_eq!(parsed.host, "my.example.com");
        assert_eq!(parsed.port, None);
    }
}
