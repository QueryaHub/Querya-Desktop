//! MongoDB driver via the official `mongodb` crate (connect + list + find).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::runtime;
use super::url_sanitize::{strip_userinfo, with_password};
use futures_util::TryStreamExt;
use mongodb::bson::{doc, Document};
use mongodb::options::{ClientOptions, FindOptions, Tls, TlsOptions};
use mongodb::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Flutter `kMongoDefaultFindLimit` parity.
pub const DEFAULT_FIND_LIMIT: i64 = 1000;

pub struct MongoSession {
    id: ConnectionId,
    host: String,
    port: u16,
    database: String,
    client: Arc<Mutex<Option<Client>>>,
}

impl MongoSession {
    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn database(&self) -> &str {
        &self.database
    }

    pub fn clone_handle(&self) -> Self {
        Self {
            id: self.id.clone(),
            host: self.host.clone(),
            port: self.port,
            database: self.database.clone(),
            client: Arc::clone(&self.client),
        }
    }

    fn with_client<T>(
        &self,
        f: impl FnOnce(&Client) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        // Clone the handle out from under the guard and drop the lock
        // before the stream runs: the mongodb Client is Arc-backed, so the
        // guard only covers the hand-off. A guard held across `block_on`
        // serialized every concurrent call through one lock slot (R2).
        let client = {
            let guard = self
                .client
                .lock()
                .map_err(|_| ConnectionError::io("mongo client lock poisoned"))?;
            guard
                .as_ref()
                .ok_or_else(|| ConnectionError::Disconnected {
                    id: self.id.clone(),
                })?
                .clone()
        };
        f(&client)
    }

    pub fn ping(&self) -> ConnectionResult<String> {
        self.with_client(|client| {
            let client = client.clone();
            runtime::block_on_handed_off(async move {
                client
                    .database("admin")
                    .run_command(doc! { "ping": 1 })
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?;
                Ok("ok".into())
            })
        })
    }

    pub fn list_databases(&self) -> ConnectionResult<Vec<String>> {
        self.with_client(|client| {
            let client = client.clone();
            runtime::block_on_handed_off(async move {
                client
                    .list_database_names()
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
            })
        })
    }

    pub fn list_collections(&self, database: &str) -> ConnectionResult<Vec<String>> {
        let db = database.trim();
        if db.is_empty() {
            return Err(ConnectionError::invalid_config("mongo database is empty"));
        }
        self.with_client(|client| {
            let client = client.clone();
            // #2267: the hand-off future must be Send + 'static — the
            // database name is owned for the call.
            let db = db.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .list_collection_names()
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
            })
        })
    }

    pub fn find(
        &self,
        database: &str,
        collection: &str,
        filter_json: Option<&str>,
        sort_json: Option<&str>,
        limit: Option<i64>,
    ) -> ConnectionResult<MongoFindResult> {
        let db = database.trim();
        let coll = collection.trim();
        if db.is_empty() || coll.is_empty() {
            return Err(ConnectionError::invalid_config(
                "mongo database and collection are required",
            ));
        }
        let limit = limit
            .unwrap_or(DEFAULT_FIND_LIMIT)
            .clamp(1, DEFAULT_FIND_LIMIT);

        let filter = parse_document(filter_json, "filter")?;
        // An absent sort is an empty document — natural order, as before.
        let sort = parse_document(sort_json, "sort")?;

        self.with_client(|client| {
            let client = client.clone();
            // #2267: the hand-off future must be Send + 'static — the
            // database and collection names are owned for the call.
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                let options = FindOptions::builder().limit(limit).sort(sort).build();
                let mut cursor = client
                    .database(&db)
                    .collection::<Document>(&coll)
                    .find(filter)
                    .with_options(options)
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?;

                // Capacity hint: the cursor is bounded by `limit` (#2052).
                let mut documents = Vec::with_capacity(limit.try_into().unwrap_or(0));
                while let Some(doc) = cursor
                    .try_next()
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?
                {
                    let json = bson_document_to_json(&doc)?;
                    documents.push(json);
                }
                let truncated = documents.len() as i64 >= limit;
                Ok(MongoFindResult {
                    documents,
                    truncated,
                })
            })
        })
    }

    /// #2097: count the documents matching `filter_json` (all of them
    /// without it) — the `count_documents` MCP tool's backend.
    pub fn count(
        &self,
        database: &str,
        collection: &str,
        filter_json: Option<&str>,
    ) -> ConnectionResult<i64> {
        let db = database.trim();
        let coll = collection.trim();
        if db.is_empty() || coll.is_empty() {
            return Err(ConnectionError::invalid_config(
                "mongo database and collection are required",
            ));
        }
        let filter = parse_document(filter_json, "filter")?;
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .collection::<Document>(&coll)
                    .count_documents(filter)
                    .await
                    .map(|n| n as i64)
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
            })
        })
    }
}

/// #2097: a JSON document argument → BSON; `None`/blank → the empty document.
fn parse_document(json: Option<&str>, what: &str) -> ConnectionResult<Document> {
    match json.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let v: JsonValue = serde_json::from_str(raw).map_err(|e| {
                ConnectionError::invalid_config(format!("invalid mongo {what} JSON: {e}"))
            })?;
            mongodb::bson::to_document(&v).map_err(|e| {
                ConnectionError::invalid_config(format!("mongo {what} must be an object: {e}"))
            })
        }
        None => Ok(Document::new()),
    }
}

impl ConnectionSession for MongoSession {
    fn id(&self) -> &ConnectionId {
        &self.id
    }

    fn driver(&self) -> DriverKind {
        DriverKind::Mongo
    }

    fn disconnect(&self) -> ConnectionResult<()> {
        let mut guard = self
            .client
            .lock()
            .map_err(|_| ConnectionError::io("mongo client lock poisoned"))?;
        *guard = None;
        Ok(())
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

#[derive(Debug, Clone)]
pub struct MongoConnectParams {
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: Option<String>,
    pub password: Option<String>,
    pub auth_source: Option<String>,
    pub id: Option<ConnectionId>,
    /// Canonical ssl mode from the profile (#2415); `None` → the driver
    /// default.
    pub ssl_mode: Option<String>,
}

/// #2415: the canonical ssl mode → the driver's TLS option. Every mode
/// but `disable` raises TLS with the system trust store (the driver has
/// no per-mode vocabulary — shortcut documented in `ssl::session_tls`);
/// `None` keeps the driver default, so a pasted `tls=true` URI still
/// applies.
fn tls_option(ssl_mode: Option<&str>) -> Option<Tls> {
    ssl_mode.map(|raw| {
        if super::ssl::session_tls(raw) {
            Tls::Enabled(TlsOptions::default())
        } else {
            Tls::Disabled
        }
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoFindResult {
    /// #2292 R10: each document as pre-serialized JSON — the Value tree
    /// the old path built per document (and re-serialized over the wire)
    /// is gone (#2043 pattern).
    pub documents: Vec<Box<serde_json::value::RawValue>>,
    pub truncated: bool,
}

/// #2292 R10: Box<RawValue> has no derived equality — compare the raw
/// JSON text instead.
impl PartialEq for MongoFindResult {
    fn eq(&self, other: &Self) -> bool {
        self.truncated == other.truncated
            && self.documents.len() == other.documents.len()
            && self
                .documents
                .iter()
                .zip(&other.documents)
                .all(|(a, b)| a.get() == b.get())
    }
}

/// Open a Mongo client and smoke with ping.
pub fn open_mongo(params: MongoConnectParams) -> ConnectionResult<MongoSession> {
    let host = params.host.trim();
    let database = params.database.trim();
    if host.is_empty() {
        return Err(ConnectionError::invalid_config("mongo host is empty"));
    }
    if params.port == 0 {
        return Err(ConnectionError::invalid_config("mongo port is 0"));
    }
    let database = if database.is_empty() {
        "querya".to_owned()
    } else {
        database.to_owned()
    };

    // Persisted URLs are stripped of userinfo by the command layer (#2021) —
    // re-insert the resolved password so keyring/typed secrets still auth.
    let uri = if host.contains("://") {
        match params.password.as_deref().filter(|s| !s.is_empty()) {
            Some(pw) => with_password(host, params.username.as_deref(), pw),
            None => host.to_owned(),
        }
    } else {
        build_uri(
            host,
            params.port,
            &database,
            params.username.as_deref(),
            params.password.as_deref(),
            params.auth_source.as_deref(),
        )
    };

    let client = runtime::block_on(async {
        let mut opts = ClientOptions::parse(&uri)
            .await
            .map_err(|e| ConnectionError::invalid_config(format!("invalid mongo uri: {e}")))?;
        opts.server_selection_timeout = Some(Duration::from_secs(8));
        opts.connect_timeout = Some(Duration::from_secs(8));
        // #2415: the session-layer TLS intent (canonical ssl mode) lands
        // here — after the URI parse so a mode always beats the scheme
        // default, and `None` keeps whatever the URI carried.
        if let Some(tls) = tls_option(params.ssl_mode.as_deref()) {
            opts.tls = Some(tls);
        }
        Client::with_options(opts)
            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
    })?;

    runtime::block_on(async {
        client
            .database("admin")
            .run_command(doc! { "ping": 1 })
            .await
            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
    })?;

    let id = params
        .id
        .filter(|i| !i.as_str().trim().is_empty())
        .unwrap_or_default();

    Ok(MongoSession {
        id,
        host: strip_userinfo(host),
        port: params.port,
        database,
        client: Arc::new(Mutex::new(Some(client))),
    })
}

fn build_uri(
    host: &str,
    port: u16,
    database: &str,
    username: Option<&str>,
    password: Option<&str>,
    auth_source: Option<&str>,
) -> String {
    // The database path segment and the authSource query value go through
    // the same percent-encoding as the credentials: a db name with `/`,
    // `?`, `#` or a space used to break URI parsing or silently retarget
    // the connection (#2026).
    let auth_db = urlencoding_user(auth_source.unwrap_or("admin"));
    let db = urlencoding_user(database);
    match (username.filter(|s| !s.is_empty()), password) {
        (Some(user), Some(pw)) if !pw.is_empty() => {
            format!(
                "mongodb://{}:{}@{}:{}/{}?authSource={}",
                urlencoding_user(user),
                urlencoding_user(pw),
                host,
                port,
                db,
                auth_db
            )
        }
        (Some(user), _) => format!(
            "mongodb://{}@{}:{}/{}?authSource={}",
            urlencoding_user(user),
            host,
            port,
            db,
            auth_db
        ),
        _ => format!("mongodb://{host}:{port}/{db}"),
    }
}

fn urlencoding_user(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// #2292 R10: bson straight into the JSON string — no per-document Value
/// tree between the driver and the wire.
fn bson_document_to_json(doc: &Document) -> ConnectionResult<Box<serde_json::value::RawValue>> {
    let s = serde_json::to_string(doc)
        .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?;
    serde_json::value::RawValue::from_string(s)
        .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skip_live() -> bool {
        if std::env::var_os("QUERYA_SKIP_MONGO").is_some() {
            eprintln!("skip mongo live test (QUERYA_SKIP_MONGO)");
            return true;
        }
        false
    }

    fn live_params() -> MongoConnectParams {
        let uri = std::env::var("QUERYA_MONGO_URI").unwrap_or_else(|_| {
            "mongodb://querya:querya@127.0.0.1:27017/querya?authSource=admin".into()
        });
        MongoConnectParams {
            host: uri,
            port: 27017,
            database: "querya".into(),
            username: None,
            password: None,
            auth_source: None,
            id: None,
            ssl_mode: None,
        }
    }

    /// #2026: the database segment and authSource are percent-encoded like
    /// the credentials — a weird db name must not break URI parsing or
    /// silently retarget the connection.
    #[test]
    fn build_uri_encodes_database_and_auth_source() {
        let uri = build_uri(
            "127.0.0.1",
            27017,
            "my db/a?b#c",
            Some("user name"),
            Some("p@ss:word"),
            Some("auth source"),
        );
        assert_eq!(
            uri,
            "mongodb://user%20name:p%40ss%3Aword@127.0.0.1:27017/\
             my%20db%2Fa%3Fb%23c?authSource=auth%20source"
        );
        // The no-credentials branch encodes the database too.
        assert_eq!(
            build_uri("h", 27017, "a/b c", None, None, None),
            "mongodb://h:27017/a%2Fb%20c"
        );
        // The user-only branch encodes database + authSource as well.
        assert_eq!(
            build_uri("h", 27017, "db", Some("u"), None, Some("a b")),
            "mongodb://u@h:27017/db?authSource=a%20b"
        );
    }

    #[test]
    fn open_rejects_empty_host() {
        let result = open_mongo(MongoConnectParams {
            host: "  ".into(),
            port: 27017,
            database: "querya".into(),
            username: None,
            password: None,
            auth_source: None,
            id: None,
            ssl_mode: None,
        });
        assert!(matches!(result, Err(ConnectionError::InvalidConfig { .. })));
    }

    /// #2415: session-layer TLS — the canonical ssl mode maps to the
    /// driver's TLS option; `disable` disables, `None` keeps the driver
    /// default. Pure: no live server.
    #[test]
    fn tls_option_maps_the_canonical_modes() {
        assert_eq!(tls_option(None), None);
        assert_eq!(tls_option(Some("disable")), Some(Tls::Disabled));
        for mode in ["prefer", "require", "verify-ca", "verify-full"] {
            assert_eq!(
                tls_option(Some(mode)),
                Some(Tls::Enabled(TlsOptions::default())),
                "{mode} must raise TLS"
            );
        }
    }

    #[test]
    fn live_ping_list_find() {
        if skip_live() {
            return;
        }
        // Fail-closed (#2373): a connect error must fail the test loudly —
        // silent skips once hid the container-less CI run. The
        // QUERYA_SKIP_MONGO escape hatch for local runs without Docker is
        // checked by `skip_live()` above.
        let session = match open_mongo(live_params()) {
            Ok(s) => s,
            Err(e) => panic!("mongo live test: connect failed: {e}"),
        };
        assert_eq!(session.ping().unwrap(), "ok");
        let dbs = session.list_databases().unwrap();
        assert!(dbs.iter().any(|d| d == "querya"), "{dbs:?}");
        let cols = session.list_collections("querya").unwrap();
        assert!(
            cols.iter().any(|c| c == "users"),
            "expected users in {cols:?}"
        );
        let found = session
            .find("querya", "users", None, None, Some(5))
            .unwrap();
        assert!(!found.documents.is_empty(), "users should have docs");
        session.disconnect().unwrap();
    }
}
