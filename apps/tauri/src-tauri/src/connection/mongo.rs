//! MongoDB driver via the official `mongodb` crate (connect + list + find).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::runtime;
use super::url_sanitize::{strip_userinfo, with_password};
use futures_util::TryStreamExt;
use mongodb::bson::{doc, oid::ObjectId, Bson, Document};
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
        skip: Option<i64>,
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
        // #2090: pagination — a negative skip is the first page, not an error.
        let skip = skip.unwrap_or(0).max(0);

        // The filter is what the user typed in the explorer's box — a pasted
        // 24-hex `_id` is an ObjectId there (the `find_and_count` pairing
        // below wraps the same way, so the pager's total cannot disagree).
        let filter = parse_document(filter_json, "filter", true)?;
        // An absent sort is an empty document — natural order, as before.
        let sort = parse_document(sort_json, "sort", false)?;

        self.with_client(|client| {
            let client = client.clone();
            // #2267: the hand-off future must be Send + 'static — the
            // database and collection names are owned for the call.
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                let options = FindOptions::builder()
                    .limit(limit)
                    .sort(sort)
                    .skip(skip as u64)
                    .build();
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
                    documents.push(bson_to_ejson_text(Bson::Document(doc))?);
                }
                let truncated = documents.len() as i64 >= limit;
                Ok(MongoFindResult {
                    documents,
                    truncated,
                })
            })
        })
    }

    /// Count the documents matching `filter_json` (all of them without it)
    /// — the `count_documents` MCP tool's backend (#2097) and the explorer's
    /// pagination total (#2090, Flutter `MongoDocumentsView._count` parity).
    pub fn count(
        &self,
        database: &str,
        collection: &str,
        filter_json: Option<&str>,
    ) -> ConnectionResult<i64> {
        let (db, coll) = target(database, collection)?;
        let filter = parse_document(filter_json, "filter", true)?;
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

    /// #2090: insert one document — returns the new `_id` as Extended JSON.
    pub fn insert_document(
        &self,
        database: &str,
        collection: &str,
        document_json: &str,
    ) -> ConnectionResult<String> {
        let (db, coll) = target(database, collection)?;
        let document = document_of(document_json)?;
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .collection::<Document>(&coll)
                    .insert_one(document)
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
                    .and_then(|r| bson_to_ejson_text(r.inserted_id))
            })
        })
    }

    /// #2090: replace the document matching `filter_json` with
    /// `document_json` — the edit path, Flutter
    /// `mongoFullDocumentReplacement` (a whole-document `replaceOne`, so a
    /// key the user dropped is dropped, not `$set`-merged).
    ///
    /// Returns the documents the filter MATCHED, not the ones it modified:
    /// `modified_count` is 0 for a byte-identical replace too, so it cannot
    /// tell "nothing was there" from "nothing changed".
    pub fn replace_document(
        &self,
        database: &str,
        collection: &str,
        filter_json: Option<&str>,
        document_json: &str,
    ) -> ConnectionResult<u64> {
        let (db, coll) = target(database, collection)?;
        // The shell builds this filter from the document it read — the
        // stored `_id` keeps its own type, no hex heuristic here.
        let filter = parse_document(filter_json, "filter", false)?;
        let document = document_of(document_json)?;
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .collection::<Document>(&coll)
                    .replace_one(filter, document)
                    .await
                    .map(|r| r.matched_count)
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
            })
        })
    }

    /// #2090: delete one document matching `filter_json` — the row's
    /// Delete action, Flutter `deleteOne({_id})` parity.
    pub fn delete_document(
        &self,
        database: &str,
        collection: &str,
        filter_json: Option<&str>,
    ) -> ConnectionResult<u64> {
        let (db, coll) = target(database, collection)?;
        let filter = parse_document(filter_json, "filter", false)?;
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .collection::<Document>(&coll)
                    .delete_one(filter)
                    .await
                    .map(|r| r.deleted_count)
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
            })
        })
    }
}

const MONGO_BANNED_OPERATORS: [&str; 3] = ["$where", "$function", "$accumulator"];
const MONGO_MAX_DEPTH: usize = 12;
const MONGO_MAX_KEYS: usize = 500;

/// Flutter `McpMongoGuard.refusal` parity: server-side JavaScript, documents
/// nested past [`MONGO_MAX_DEPTH`] and beyond [`MONGO_MAX_KEYS`] fields are
/// refused before the query document reaches the server.
pub fn mongo_guard(value: &serde_json::Value, what: &str) -> Result<(), ConnectionError> {
    if !value.is_object() {
        return Err(ConnectionError::invalid_config(format!(
            "{what} must be a JSON object."
        )));
    }
    fn walk(
        value: &serde_json::Value,
        depth: usize,
        keys: &mut usize,
        what: &str,
    ) -> Result<(), ConnectionError> {
        if depth > MONGO_MAX_DEPTH {
            return Err(ConnectionError::invalid_config(format!(
                "{what} is nested more than {MONGO_MAX_DEPTH} levels deep."
            )));
        }
        match value {
            serde_json::Value::Object(map) => {
                for (key, inner) in map {
                    *keys += 1;
                    if *keys > MONGO_MAX_KEYS {
                        return Err(ConnectionError::invalid_config(format!(
                            "{what} has more than {MONGO_MAX_KEYS} fields."
                        )));
                    }
                    if MONGO_BANNED_OPERATORS.contains(&key.as_str()) {
                        return Err(ConnectionError::invalid_config(format!(
                            "{key} runs JavaScript on the server and is not allowed. \
                             Use plain comparison operators ($eq, $gt, $in, ...)."
                        )));
                    }
                    walk(inner, depth + 1, keys, what)?;
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    // A huge `$in` list is as heavy as as many keys.
                    *keys += 1;
                    if *keys > MONGO_MAX_KEYS {
                        return Err(ConnectionError::invalid_config(format!(
                            "{what} has more than {MONGO_MAX_KEYS} fields or list items."
                        )));
                    }
                    walk(item, depth + 1, keys, what)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    walk(value, 0, &mut 0, what)
}

/// #2097: a JSON document argument → BSON; `None`/blank → the empty document.
///
/// #2090: the parse goes through `bson_of`, so Extended JSON (`$oid`, `$date`,
/// …) means here what it means in the explorer. `wrap_hex_id` is the hex-`_id`
/// heuristic for the filter the USER typed — a shell-built filter passes
/// `false` and keeps the stored type.
fn parse_document(json: Option<&str>, what: &str, wrap_hex_id: bool) -> ConnectionResult<Document> {
    match json.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let value: JsonValue = serde_json::from_str(raw).map_err(|e| {
                ConnectionError::invalid_config(format!("invalid mongo {what} JSON: {e}"))
            })?;
            // #2090: the explorer's filter goes through the same gate the MCP
            // tools use, so `$where` and a 10 000-key document are refused here
            // too, not only on the agent-driven path.
            mongo_guard(&value, what)?;
            bson_of_value(&value, wrap_hex_id)?
                .as_document()
                .cloned()
                .ok_or_else(|| {
                    ConnectionError::invalid_config(format!("mongo {what} must be an object"))
                })
        }
        None => Ok(Document::new()),
    }
}

/// #2090: the shared db/collection guard for the CRUD commands.
fn target<'a>(database: &'a str, collection: &'a str) -> ConnectionResult<(&'a str, &'a str)> {
    let db = database.trim();
    let coll = collection.trim();
    if db.is_empty() || coll.is_empty() {
        return Err(ConnectionError::invalid_config(
            "mongo database and collection are required",
        ));
    }
    Ok((db, coll))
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoFindResult {
    /// #2292 R10: each document as pre-serialized JSON — the Value tree
    /// the old path built per document (and re-serialized over the wire)
    /// is gone (#2043 pattern).
    ///
    /// #2090: the text itself, so the editor can pre-fill the document the
    /// server wrote instead of a JS round-trip of it.
    pub documents: Vec<String>,
    pub truncated: bool,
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
///
/// #2090: the JSON is **relaxed Extended JSON**, the wire shape the table /
/// tree views read their BSON types from: an ObjectId is `{"$oid": …}`
/// again instead of a bare hex string indistinguishable from a plain one
/// (Flutter parity: `mongo_ejson.dart` + `mongo_value_display.dart`).
///
/// The text rides verbatim (`Vec<String>`, not inlined `RawValue`) so the
/// editor can pre-fill from it: a JS re-serialisation of the parsed document
/// would re-type an int64 as int32.
fn bson_to_ejson_text(bson: Bson) -> ConnectionResult<String> {
    serde_json::to_string(&relaxed_extjson(bson))
        .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
}

/// Relaxed Extended JSON with **one deviation**: an Int64 keeps its
/// `{"$numberLong": "…"}` tag instead of riding as a JSON number, because JS
/// numbers are floats — a long past 2^53 would lose its low digits before the
/// table / tree / JSON views ever saw it. Everything else is the driver's own
/// relaxed writer (Decimal128, Binary, regex, ObjectId, dates, …).
fn relaxed_extjson(bson: Bson) -> serde_json::Value {
    match bson {
        Bson::Document(document) => serde_json::Value::Object(
            document
                .into_iter()
                .map(|(key, value)| (key, relaxed_extjson(value)))
                .collect(),
        ),
        Bson::Array(values) => {
            serde_json::Value::Array(values.into_iter().map(relaxed_extjson).collect())
        }
        Bson::Int64(value) => {
            let mut tagged = serde_json::Map::new();
            tagged.insert(
                "$numberLong".to_owned(),
                JsonValue::String(value.to_string()),
            );
            JsonValue::Object(tagged)
        }
        other => other.into_relaxed_extjson(),
    }
}

/// #2090: Extended JSON (relaxed or canonical) → BSON — the direction the
/// editor's `$oid` / `$date` / `$binary` round trip needs.
fn bson_of(raw: &str, wrap_hex_id: bool) -> ConnectionResult<Bson> {
    let value: JsonValue = serde_json::from_str(raw)
        .map_err(|e| ConnectionError::invalid_config(format!("invalid mongo JSON: {e}")))?;
    bson_of_value(&value, wrap_hex_id)
}

fn bson_of_value(value: &JsonValue, wrap_hex_id: bool) -> ConnectionResult<Bson> {
    let mut bson = Bson::try_from(value.clone()).map_err(|e| {
        ConnectionError::invalid_config(format!("mongo JSON must be Extended JSON: {e}"))
    })?;
    // Flutter `mongoFilterFromJson` parity: a pasted 24-char hex `_id` is an
    // ObjectId, not a string that matches nothing. Only the FILTER the user
    // types asks for it (`wrap_hex_id`): a filter or a document the shell
    // built from a stored one must keep the stored type, or a document whose
    // `_id` really is a string stops matching its own edit.
    if wrap_hex_id {
        if let Bson::Document(document) = &mut bson {
            if let Some(Bson::String(id)) = document.get("_id") {
                if let Ok(oid) = ObjectId::parse_str(id) {
                    document.insert("_id", Bson::ObjectId(oid));
                }
            }
        }
    }
    Ok(bson)
}

/// An inserted / replacement document: always required.
fn document_of(raw: &str) -> ConnectionResult<Document> {
    bson_of(raw, false)?
        .as_document()
        .cloned()
        .ok_or_else(|| ConnectionError::invalid_config("mongo document must be an object"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::str::FromStr;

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

    /// #2097: the Mongo guard refusals — server-side JavaScript, a filter
    /// nested past the depth cap, a document with too many fields, and a
    /// non-object at the top. Pure: no live server.
    #[test]
    fn mongo_guard_refuses_js_depth_and_size() {
        let refusal = mongo_guard(&json!({ "$where": "this.age > 21" }), "filter")
            .expect_err("a $where filter is refused")
            .to_string();
        assert!(refusal.contains("JavaScript"), "{refusal}");

        // 13 levels of nesting: deeper than MONGO_MAX_DEPTH.
        let mut deep = json!({ "leaf": 1 });
        for _ in 0..=MONGO_MAX_DEPTH {
            deep = json!({ "level": deep });
        }
        let refusal = mongo_guard(&deep, "sort")
            .expect_err("the deep filter is refused")
            .to_string();
        assert!(refusal.contains("nested more than"), "{refusal}");

        let mut wide = serde_json::Map::new();
        for i in 0..=(MONGO_MAX_KEYS) {
            wide.insert(format!("field_{i}"), json!(i));
        }
        let refusal = mongo_guard(&serde_json::Value::Object(wide), "filter")
            .expect_err("the wide filter is refused")
            .to_string();
        assert!(refusal.contains("more than 500 fields"), "{refusal}");

        assert!(mongo_guard(&json!(5), "filter").is_err(), "not an object");
        assert!(mongo_guard(&json!({ "age": { "$gt": 21 } }), "filter").is_ok());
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

    /// #2090: the wire is relaxed Extended JSON — every BSON type the
    /// explorer renders carries its `$`-tag again instead of flattening into
    /// the plain-JSON look-alike (Flutter `mongo_ejson.dart` parity).
    /// Pure: no live server.
    #[test]
    fn documents_cross_the_wire_as_typed_ejson() {
        let document = doc! {
            "_id": ObjectId::parse_str("507f1f77bcf86cd799439011").unwrap(),
            "oid_field": ObjectId::parse_str("507f1f77bcf86cd799439012").unwrap(),
            "bin": mongodb::bson::Binary {
                subtype: mongodb::bson::spec::BinarySubtype::Generic,
                bytes: vec![0xde, 0xad, 0xbe, 0xef],
            },
            "regex": mongodb::bson::Regex {
                pattern: "^querya".into(),
                options: "i".into(),
            },
            "dec": mongodb::bson::Decimal128::from_str("12345678901234.5678").unwrap(),
            "date": mongodb::bson::DateTime::parse_rfc3339_str("2025-08-26T10:30:00Z").unwrap(),
            "long": 9_223_372_036_854_775_807i64,
        };
        let json = bson_to_ejson_text(Bson::Document(document)).unwrap();
        assert!(
            json.contains(r#""_id":{"$oid":"507f1f77bcf86cd799439011"}"#),
            "{json}"
        );
        assert!(
            json.contains(r#""$oid":"507f1f77bcf86cd799439012""#),
            "{json}"
        );
        // Binary keeps its base64 payload AND its subtype.
        assert!(
            json.contains(r#""$binary":{"base64":"3q2+7w==","subType":"00"}"#),
            "{json}"
        );
        assert!(
            json.contains(r#""$regularExpression":{"pattern":"^querya","options":"i"}"#),
            "{json}"
        );
        assert!(
            json.contains(r#""$numberDecimal":"12345678901234.5678""#),
            "{json}"
        );
        assert!(json.contains(r#""$date":"2025-08-26T10:30:00Z""#), "{json}");
        // A long keeps its tag: a JS number would drop the low digits.
        assert!(
            json.contains(r#""$numberLong":"9223372036854775807""#),
            "{json}"
        );
    }

    /// #2090: a pasted 24-char hex `_id` is an ObjectId, not a string that
    /// matches nothing — Flutter `mongoFilterFromJson` parity.
    #[test]
    fn filters_wrap_a_hex_id_and_keep_everything_else() {
        let parse = |raw: Option<&str>| parse_document(raw, "filter", true);
        let wrapped = parse(Some(r#"{"_id":"507f1f77bcf86cd799439011"}"#)).unwrap();
        assert!(
            matches!(wrapped.get("_id"), Some(Bson::ObjectId(_))),
            "{wrapped:?}"
        );
        // An explicit `$oid` survives the same path, and a short string is
        // left alone (it is a real string id).
        let explicit = parse(Some(r#"{"_id":{"$oid":"507f1f77bcf86cd799439011"}}"#)).unwrap();
        assert!(matches!(explicit.get("_id"), Some(Bson::ObjectId(_))));
        let short = parse(Some(r#"{"_id":"abc"}"#)).unwrap();
        assert!(matches!(short.get("_id"), Some(Bson::String(_))));
        // No filter at all is the empty document; a non-object filter errors.
        assert!(parse(None).unwrap().is_empty());
        assert!(parse(Some(r#""nope""#)).is_err());
        assert!(parse(Some("{")).is_err());
    }

    /// #2090: the hex wrap is for the filter the USER typed. A filter the
    /// shell built from a stored document must keep the stored type, or a
    /// document whose `_id` is a 24-hex STRING stops matching its own edit.
    #[test]
    fn a_shell_filter_keeps_the_stored_id_type() {
        let stored = r#"{"_id":"507f1f77bcf86cd799439011"}"#;
        let wrapped = parse_document(Some(stored), "filter", true).unwrap();
        assert!(matches!(wrapped.get("_id"), Some(Bson::ObjectId(_))));
        let stored_filter = parse_document(Some(stored), "filter", false).unwrap();
        assert!(
            matches!(stored_filter.get("_id"), Some(Bson::String(_))),
            "{stored_filter:?}"
        );
        // And an inserted document keeps what was typed, like Flutter.
        assert!(matches!(
            document_of(stored).unwrap().get("_id"),
            Some(Bson::String(_))
        ));
    }

    /// #2090: an inserted / replacement document must be an object.
    #[test]
    fn documents_must_be_objects() {
        assert!(document_of(r#"{"a":1}"#).unwrap().contains_key("a"));
        assert!(document_of(r#"[1,2]"#).is_err());
        assert!(document_of("nope").is_err());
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
            .find("querya", "users", None, None, Some(5), None)
            .unwrap();
        assert!(!found.documents.is_empty(), "users should have docs");

        live_pagination(&session);
        live_typed_documents(&session);
        live_document_crud(&session);
        session.disconnect().unwrap();
    }

    /// #2090: skip/limit paging over the 100 seeded `users` — a second page
    /// is a different slice, and the count backs the pager's total.
    fn live_pagination(session: &MongoSession) {
        let total = session.count("querya", "users", None).unwrap();
        assert_eq!(total, 100, "the seed inserts 100 users");
        let first = session
            .find("querya", "users", None, None, Some(10), Some(0))
            .unwrap();
        let second = session
            .find("querya", "users", None, None, Some(10), Some(10))
            .unwrap();
        assert_eq!(first.documents.len(), 10);
        assert_eq!(second.documents.len(), 10);
        assert_ne!(first.documents, second.documents, "skip must page");
        // A past-the-end page is empty and untruncated.
        let tail = session
            .find("querya", "users", None, None, Some(10), Some(95))
            .unwrap();
        assert_eq!(tail.documents.len(), 5);
        assert!(!tail.truncated);
        // A filter reaches the count too.
        let admins = session
            .count("querya", "users", Some(r#"{"role":"admin"}"#))
            .unwrap();
        assert_eq!(admins, 20, "every 5th seeded user is an admin");
    }

    /// #2090: the seeded `types_showcase` document crosses the wire typed —
    /// the ObjectId / Decimal / Binary / regex / date the explorer renders.
    fn live_typed_documents(session: &MongoSession) {
        let found = session
            .find("querya", "types_showcase", None, None, Some(1), None)
            .unwrap();
        let json = &found.documents[0];
        assert!(json.contains(r#""$oid":""#), "{json}");
        assert!(
            json.contains(r#""$numberDecimal":"12345678901234.5678""#),
            "{json}"
        );
        assert!(json.contains(r#""$binary":{"base64""#), "{json}");
        assert!(
            json.contains(r#""$regularExpression":{"pattern":"^querya","options":"i"}"#),
            "{json}"
        );
        assert!(json.contains(r#""$date":"2026-08-26T10:30:00Z""#), "{json}");
    }

    /// #2090: insert → replace → delete round trip on a scratch collection,
    /// so the seeded ones stay untouched.
    fn live_document_crud(session: &MongoSession) {
        const COLL: &str = "explorer_probe";
        let id = session
            .insert_document(COLL, "probe", r#"{"name":"draft","score":1}"#)
            .unwrap();
        assert!(id.contains(r#""$oid""#), "{id}");
        assert_eq!(session.count(COLL, "probe", None).unwrap(), 1);

        // The edit path: a whole-document replace keyed by the inserted id —
        // the pasted hex id is wrapped as an ObjectId on the way in.
        let replaced = session
            .replace_document(
                COLL,
                "probe",
                Some(&format!(r#"{{"_id":{id}}}"#)),
                r#"{"name":"done","score":2}"#,
            )
            .unwrap();
        assert_eq!(replaced, 1);
        let found = session
            .find(COLL, "probe", None, None, Some(10), None)
            .unwrap();
        let json = &found.documents[0];
        assert!(json.contains(r#""name":"done""#), "{json}");
        assert!(!json.contains("\"score\":1"), "{json}");

        let deleted = session
            .delete_document(COLL, "probe", Some(&format!(r#"{{"_id":{id}}}"#)))
            .unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(session.count(COLL, "probe", None).unwrap(), 0);
    }
}
