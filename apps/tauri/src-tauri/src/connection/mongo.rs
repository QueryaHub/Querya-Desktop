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
use serde_json::{json, Value as JsonValue};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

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

        let (documents, truncated) = self.find_cursor(db, coll, filter, sort, None, limit, skip)?;
        Ok(MongoFindResult {
            documents,
            truncated,
        })
    }

    /// The one find: options + cursor drain + the Extended-JSON wire text.
    /// The explorer (#2090) passes `None` projection and its own limit
    /// clamp; the MQL console (#2091) its statement's.
    #[allow(clippy::too_many_arguments)]
    fn find_cursor(
        &self,
        db: &str,
        coll: &str,
        filter: Document,
        sort: Document,
        projection: Option<Document>,
        limit: i64,
        skip: i64,
    ) -> ConnectionResult<(Vec<String>, bool)> {
        self.with_client(|client| {
            let client = client.clone();
            // #2267: the hand-off future must be Send + 'static — the
            // database and collection names are owned for the call.
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                // #2458: the cursor is asked for ONE MORE than the caller's
                // limit — the (limit+1)th document is the probe that says
                // whether the result was cut (#2031 semantics: exactly-limit
                // stays untruncated). The probe is popped before the reply.
                let probe = limit + 1;
                // TypedBuilder is typestate — the projection has to ride
                // the same chain, not a reassignment.
                let options = match projection {
                    Some(projection) => FindOptions::builder()
                        .limit(probe)
                        .sort(sort)
                        .skip(skip as u64)
                        .projection(projection)
                        .build(),
                    None => FindOptions::builder()
                        .limit(probe)
                        .sort(sort)
                        .skip(skip as u64)
                        .build(),
                };
                let mut cursor = client
                    .database(&db)
                    .collection::<Document>(&coll)
                    .find(filter)
                    .with_options(options)
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?;

                // Capacity hint: the cursor is bounded by `probe` (#2052).
                let mut documents = Vec::with_capacity(probe.try_into().unwrap_or(0));
                while let Some(doc) = cursor
                    .try_next()
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?
                {
                    documents.push(bson_to_ejson_text(Bson::Document(doc))?);
                }
                // #2458: the flag means "a (limit+1)th document EXISTS", not
                // "we reached the limit" — the probe row is dropped again.
                let truncated = documents.len() as i64 > limit;
                if truncated {
                    documents.pop();
                }
                Ok((documents, truncated))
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
        self.count_documents(db, coll, filter)
    }

    /// The driver call behind [`Self::count`] — the MQL console (#2091)
    /// hands it the statement's already-converted filter.
    fn count_documents(&self, db: &str, coll: &str, filter: Document) -> ConnectionResult<i64> {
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

    /* ── #2091: MQL console executor ─────────────────────────────────
     *
     * Statements are PARSED webview-side (`src/ui/mongo/mqlParser.ts`, a
     * port of Flutter `mql_parser.dart`) and arrive as [`MqlStatement`];
     * [`MongoSession::execute_mql`] mirrors Flutter
     * `DefaultMongoQueryExecutor.execute` — same methods, same summary
     * strings, same result documents. Documents ride out as the explorer's
     * relaxed Extended-JSON text, so the console's grid reads the #2090
     * wire verbatim. */

    /// #2091: run one parsed MQL statement — a statement without a
    /// collection falls back to `default_collection` (the explorer's
    /// selection), Flutter `defaultCollection` parity.
    pub fn execute_mql(
        &self,
        database: &str,
        default_collection: Option<&str>,
        statement: &MqlStatement,
    ) -> ConnectionResult<MongoMqlResult> {
        let db = database.trim();
        if db.is_empty() {
            return Err(ConnectionError::invalid_config(
                "mongo database is required",
            ));
        }
        let started = Instant::now();
        let (documents, summary, is_mutation) =
            self.run_statement(db, default_collection, statement)?;
        Ok(MongoMqlResult {
            documents,
            summary,
            is_mutation,
            elapsed_ms: started.elapsed().as_millis(),
        })
    }

    /// The method dispatch — one arm per [`MqlMethod`], each shaped after
    /// its `mongo_query_executor.dart` case.
    fn run_statement(
        &self,
        db: &str,
        default_collection: Option<&str>,
        statement: &MqlStatement,
    ) -> ConnectionResult<(Vec<String>, String, bool)> {
        match statement.method {
            MqlMethod::Find => {
                let coll = statement_collection(statement, default_collection, "find")?;
                let filter = statement_doc(statement.filter.as_ref(), "filter", true)?;
                let sort = statement_doc(statement.sort.as_ref(), "sort", false)?;
                let projection = match statement.projection.as_ref() {
                    Some(projection) => Some(statement_doc(Some(projection), "projection", false)?),
                    None => None,
                };
                // Flutter's console find defaults to 100 documents (the
                // explorer's 1000 is its own), and `.limit(0)` means "no
                // limit" — the cursor cuts at DEFAULT_FIND_LIMIT and the
                // summary says so (`mongoFindSummary` parity).
                let limit = match statement.limit {
                    None => CONSOLE_FIND_LIMIT,
                    Some(0) => DEFAULT_FIND_LIMIT,
                    Some(n) => n.clamp(1, DEFAULT_FIND_LIMIT),
                };
                let skip = statement.skip.unwrap_or(0).max(0);
                let (documents, truncated) =
                    self.find_cursor(db, &coll, filter, sort, projection, limit, skip)?;
                // #2458: the cap summary reads the n+1 truncation flag, so a
                // collection with EXACTLY DEFAULT_FIND_LIMIT documents is
                // not told "capped; give .limit(n) for more".
                let capped = statement.limit == Some(0) && truncated;
                let summary = if capped {
                    format!(
                        "Fetched {} documents (capped at {DEFAULT_FIND_LIMIT}; \
                         give .limit(n) for more)",
                        documents.len()
                    )
                } else {
                    format!("Fetched {} documents", documents.len())
                };
                Ok((documents, summary, false))
            }
            MqlMethod::FindOne => {
                let coll = statement_collection(statement, default_collection, "findOne")?;
                let filter = statement_doc(statement.filter.as_ref(), "filter", true)?;
                // Flutter's findOne passes the filter alone — the parsed
                // projection is dropped and the limit is pinned to 1.
                let (documents, _) =
                    self.find_cursor(db, &coll, filter, Document::new(), None, 1, 0)?;
                let summary = if documents.is_empty() {
                    "No document found".to_owned()
                } else {
                    "Fetched 1 document".to_owned()
                };
                Ok((documents, summary, false))
            }
            MqlMethod::Count | MqlMethod::CountDocuments => {
                let coll = statement_collection(statement, default_collection, "count")?;
                let filter = statement_doc(statement.filter.as_ref(), "filter", true)?;
                let count = self.count_documents(db, &coll, filter)?;
                Ok((
                    vec![json_text(&json!({ "count": count }))],
                    format!("Count: {count}"),
                    false,
                ))
            }
            MqlMethod::Aggregate => {
                let coll = statement_collection(statement, default_collection, "aggregate")?;
                let stages: Vec<Document> = match statement.pipeline.as_ref() {
                    Some(pipeline) => pipeline
                        .iter()
                        .map(|stage| statement_doc(Some(stage), "pipeline stage", false))
                        .collect::<ConnectionResult<Vec<_>>>()?,
                    // Flutter: `command.pipeline ?? []`.
                    None => Vec::new(),
                };
                self.with_client(|client| {
                    let client = client.clone();
                    let db = db.to_owned();
                    let coll = coll.to_owned();
                    runtime::block_on_handed_off(async move {
                        let cursor = client
                            .database(&db)
                            .collection::<Document>(&coll)
                            .aggregate(stages)
                            .await
                            .map_err(|e| {
                                ConnectionError::driver(DriverKind::Mongo, e.to_string())
                            })?;
                        // Uncapped on purpose: Flutter's aggregate is
                        // `aggregateToStream(pipe).toList()` — a pipeline's
                        // $limit/$group stages are the user's bound, and a
                        // console cap here would diverge from the Dart side.
                        let docs = cursor.try_collect::<Vec<Document>>().await.map_err(|e| {
                            ConnectionError::driver(DriverKind::Mongo, e.to_string())
                        })?;
                        let mut documents = Vec::with_capacity(docs.len());
                        for doc in docs {
                            documents.push(bson_to_ejson_text(Bson::Document(doc))?);
                        }
                        let summary = format!("Pipeline returned {} documents", documents.len());
                        Ok((documents, summary, false))
                    })
                })
            }
            MqlMethod::InsertOne => {
                let coll = statement_collection(statement, default_collection, "insertOne")?;
                let document = match statement.document.as_ref() {
                    Some(document) => statement_doc(Some(document), "document", false)?,
                    // Flutter: `command.document ?? {}`.
                    None => Document::new(),
                };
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
                    })
                })?;
                // Flutter echoes the INSERTED document — the statement's own
                // map, not the server's `_id`.
                let echo = match statement.document.as_ref() {
                    Some(document) => json_text(document),
                    None => "{}".to_owned(),
                };
                Ok((vec![echo], "Inserted 1 document".to_owned(), true))
            }
            MqlMethod::InsertMany => {
                let coll = statement_collection(statement, default_collection, "insertMany")?;
                let documents: &[JsonValue] = match statement.documents.as_ref() {
                    Some(documents) => documents,
                    None => &[],
                };
                let converted: Vec<Document> = documents
                    .iter()
                    .map(|document| statement_doc(Some(document), "document", false))
                    .collect::<ConnectionResult<Vec<_>>>()?;
                let count = converted.len();
                if count > 0 {
                    self.with_client(|client| {
                        let client = client.clone();
                        let db = db.to_owned();
                        let coll = coll.to_owned();
                        runtime::block_on_handed_off(async move {
                            client
                                .database(&db)
                                .collection::<Document>(&coll)
                                .insert_many(converted)
                                .await
                                .map_err(|e| {
                                    ConnectionError::driver(DriverKind::Mongo, e.to_string())
                                })
                        })
                    })?;
                }
                let echoes = documents.iter().map(json_text).collect::<Vec<String>>();
                Ok((echoes, format!("Inserted {count} documents"), true))
            }
            MqlMethod::UpdateOne => {
                let coll = statement_collection(statement, default_collection, "updateOne")?;
                let filter = statement_doc(statement.filter.as_ref(), "filter", true)?;
                let update = statement_doc(statement.update.as_ref(), "update", false)?;
                self.with_client(|client| {
                    let client = client.clone();
                    let db = db.to_owned();
                    let coll = coll.to_owned();
                    runtime::block_on_handed_off(async move {
                        client
                            .database(&db)
                            .collection::<Document>(&coll)
                            .update_one(filter, update)
                            .await
                            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
                    })
                })?;
                // Flutter's fixed copy — the summary does not read the
                // counts (`mongo_query_executor.dart`).
                Ok((
                    vec![json_text(&json!({ "acknowledged": true, "ok": 1 }))],
                    "Updated successfully".to_owned(),
                    true,
                ))
            }
            MqlMethod::UpdateMany => {
                let coll = statement_collection(statement, default_collection, "updateMany")?;
                let filter = statement_doc(statement.filter.as_ref(), "filter", true)?;
                let update = statement_doc(statement.update.as_ref(), "update", false)?;
                let upsert = statement.upsert;
                let result = self.with_client(|client| {
                    let client = client.clone();
                    let db = db.to_owned();
                    let coll = coll.to_owned();
                    runtime::block_on_handed_off(async move {
                        client
                            .database(&db)
                            .collection::<Document>(&coll)
                            .update_many(filter, update)
                            .upsert(upsert)
                            .await
                            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
                    })
                })?;
                // Flutter reads the command reply's `nModified ?? n` — the
                // driver's `modified_count` is the same number.
                Ok((
                    vec![json_text(&json!({
                        "n": result.matched_count,
                        "nModified": result.modified_count,
                    }))],
                    format!("Updated {} documents", result.modified_count),
                    true,
                ))
            }
            MqlMethod::DeleteOne => {
                let coll = statement_collection(statement, default_collection, "deleteOne")?;
                let filter = statement_doc(statement.filter.as_ref(), "filter", true)?;
                let result = self.with_client(|client| {
                    let client = client.clone();
                    let db = db.to_owned();
                    let coll = coll.to_owned();
                    runtime::block_on_handed_off(async move {
                        client
                            .database(&db)
                            .collection::<Document>(&coll)
                            .delete_one(filter)
                            .await
                            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
                    })
                })?;
                // Flutter hard-codes 1 here; the driver knows better.
                let deleted = result.deleted_count as i64;
                Ok((
                    vec![json_text(&json!({
                        "acknowledged": true,
                        "deletedCount": deleted,
                    }))],
                    format!(
                        "Deleted {deleted} document{}",
                        if deleted == 1 { "" } else { "s" }
                    ),
                    true,
                ))
            }
            MqlMethod::DeleteMany => {
                let coll = statement_collection(statement, default_collection, "deleteMany")?;
                let filter = statement_doc(statement.filter.as_ref(), "filter", true)?;
                let result = self.with_client(|client| {
                    let client = client.clone();
                    let db = db.to_owned();
                    let coll = coll.to_owned();
                    runtime::block_on_handed_off(async move {
                        client
                            .database(&db)
                            .collection::<Document>(&coll)
                            .delete_many(filter)
                            .await
                            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
                    })
                })?;
                let deleted = result.deleted_count as i64;
                Ok((
                    vec![json_text(&json!({ "n": deleted }))],
                    format!("Deleted {deleted} documents"),
                    true,
                ))
            }
            MqlMethod::Drop => {
                let coll = statement_collection(statement, default_collection, "drop")?;
                self.with_client(|client| {
                    let client = client.clone();
                    let db = db.to_owned();
                    let coll = coll.to_owned();
                    runtime::block_on_handed_off(async move {
                        client
                            .database(&db)
                            .collection::<Document>(&coll)
                            .drop()
                            .await
                            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
                    })
                })?;
                Ok((
                    vec![json_text(&json!({ "dropped": coll, "ok": 1 }))],
                    format!("Collection \"{coll}\" dropped"),
                    true,
                ))
            }
            MqlMethod::Stats => {
                let coll = statement_collection(statement, default_collection, "stats")?;
                // Flutter `getCollectionStats`: `runCommand({collStats})`.
                let command = doc! { "collStats": coll.as_str() };
                self.with_client(|client| {
                    let client = client.clone();
                    let db = db.to_owned();
                    runtime::block_on_handed_off(async move {
                        let res = client
                            .database(&db)
                            .run_command(command)
                            .await
                            .map_err(|e| {
                                ConnectionError::driver(DriverKind::Mongo, e.to_string())
                            })?;
                        Ok((
                            vec![bson_to_ejson_text(Bson::Document(res))?],
                            "Collection stats retrieved".to_owned(),
                            false,
                        ))
                    })
                })
            }
            MqlMethod::RunCommand => {
                let command = match statement.command_map.as_ref() {
                    Some(map) => statement_doc(Some(map), "command", false)?,
                    // Flutter: `command.commandMap ?? {}`.
                    None => Document::new(),
                };
                refuse_command_js(&command)?;
                // Flutter times the command itself — the summary carries
                // its own milliseconds.
                let started = Instant::now();
                let res = self.with_client(|client| {
                    let client = client.clone();
                    let db = db.to_owned();
                    runtime::block_on_handed_off(async move {
                        client
                            .database(&db)
                            .run_command(command)
                            .await
                            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
                    })
                })?;
                let summary = format!("Command executed in {}ms", started.elapsed().as_millis());
                Ok((
                    vec![bson_to_ejson_text(Bson::Document(res))?],
                    summary,
                    false,
                ))
            }
            MqlMethod::GetCollectionNames => {
                let names = self.list_collections(db)?;
                let documents = names
                    .iter()
                    .map(|name| json_text(&json!({ "name": name })))
                    .collect();
                Ok((
                    documents,
                    format!("Found {} collections", names.len()),
                    false,
                ))
            }
            MqlMethod::Unknown => Err(ConnectionError::invalid_config(
                "Unknown or unsupported MQL method",
            )),
        }
    }
    /// #2092: the indexes of one collection — names, keys and options from
    /// `listIndexes`, sizes from `collStats.indexSizes` (Flutter
    /// `getIndexesWithStats` parity: a stats failure only blanks the sizes).
    pub fn list_indexes(
        &self,
        database: &str,
        collection: &str,
    ) -> ConnectionResult<Vec<MongoIndexInfo>> {
        let (db, coll) = target(database, collection)?;
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                let database = client.database(&db);
                let mut cursor = database
                    .collection::<Document>(&coll)
                    .list_indexes()
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?;
                let mut indexes = Vec::new();
                while let Some(model) = cursor
                    .try_next()
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?
                {
                    indexes.push(index_info(&model));
                }
                // Sizes are a nicety: collStats can fail (or lag) and the
                // list itself must still render.
                if let Ok(stats) = database.run_command(doc! { "collStats": &coll }).await {
                    if let Ok(sizes) = stats.get_document("indexSizes") {
                        for info in &mut indexes {
                            info.size_bytes = numeric_i64(sizes, &info.name);
                        }
                    }
                }
                Ok(indexes)
            })
        })
    }

    /// #2092: create one index. The keys ride through `RawDocumentBuf` so a
    /// compound index keeps the field order the dialog built (a serde_json
    /// map would sort them alphabetically). Returns the created index name —
    /// the caller's when given, else the server's `field_1_field2_1` shape
    /// computed the same way the driver's `update_name` does.
    #[allow(clippy::too_many_arguments)]
    pub fn create_index(
        &self,
        database: &str,
        collection: &str,
        keys_json: &str,
        name: Option<&str>,
        unique: bool,
        sparse: bool,
        expire_after_seconds: Option<i64>,
    ) -> ConnectionResult<String> {
        let (db, coll) = target(database, collection)?;
        let keys = keys_document(keys_json)?;
        if keys.is_empty() {
            return Err(ConnectionError::invalid_config(
                "index needs at least one key",
            ));
        }
        let name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let computed = name.clone().unwrap_or_else(|| default_index_name(&keys));

        // The spec nests the keys under `key` (Flutter `createIndex` parity):
        // a field literally named `name`/`unique` must not collide with the
        // option keys.
        let mut spec = doc! { "key": keys };
        spec.insert("name", computed.as_str());
        if unique {
            spec.insert("unique", true);
        }
        if sparse {
            spec.insert("sparse", true);
        }
        if let Some(secs) = expire_after_seconds.filter(|s| *s >= 0) {
            spec.insert("expireAfterSeconds", secs);
        }

        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .run_command(doc! {
                        "createIndexes": coll.as_str(),
                        "indexes": [spec],
                    })
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?;
                Ok(computed)
            })
        })
    }

    /// #2092: drop one index — `_id_` is refused like in the Flutter view.
    pub fn drop_index(&self, database: &str, collection: &str, name: &str) -> ConnectionResult<()> {
        let (db, coll) = target(database, collection)?;
        let name = name.trim();
        if name.is_empty() {
            return Err(ConnectionError::invalid_config("index name is empty"));
        }
        if name == "_id_" {
            return Err(ConnectionError::invalid_config(
                "primary index _id_ cannot be dropped",
            ));
        }
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            let name = name.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .collection::<Document>(&coll)
                    .drop_index(name)
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
            })
        })
    }

    /// #2092: per-collection doc counts and sizes for the tree — one
    /// collStats per collection, a failing collection degrades to `None`
    /// counts instead of dropping it (Flutter `getCollectionStats` parity).
    pub fn collection_stats(&self, database: &str) -> ConnectionResult<Vec<MongoCollectionStat>> {
        let db = database.trim();
        if db.is_empty() {
            return Err(ConnectionError::invalid_config("mongo database is empty"));
        }
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            runtime::block_on_handed_off(async move {
                let database = client.database(&db);
                let mut names = database
                    .list_collection_names()
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))?;
                names.sort();
                let mut stats = Vec::with_capacity(names.len());
                for name in names {
                    let entry = match database.run_command(doc! { "collStats": &name }).await {
                        Ok(document) => MongoCollectionStat {
                            name,
                            count: numeric_i64(&document, "count"),
                            size: numeric_i64(&document, "size"),
                        },
                        Err(_) => MongoCollectionStat {
                            name,
                            count: None,
                            size: None,
                        },
                    };
                    stats.push(entry);
                }
                Ok(stats)
            })
        })
    }

    /// #2092: create a collection from the tree's input row.
    pub fn create_collection(&self, database: &str, collection: &str) -> ConnectionResult<()> {
        let (db, coll) = target(database, collection)?;
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .create_collection(coll)
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
            })
        })
    }

    /// #2092: drop a collection — the tree's Del action, behind a confirm.
    pub fn drop_collection(&self, database: &str, collection: &str) -> ConnectionResult<()> {
        let (db, coll) = target(database, collection)?;
        self.with_client(|client| {
            let client = client.clone();
            let db = db.to_owned();
            let coll = coll.to_owned();
            runtime::block_on_handed_off(async move {
                client
                    .database(&db)
                    .collection::<Document>(&coll)
                    .drop()
                    .await
                    .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
            })
        })
    }
}

/// #2092: one index row — what the explorer's index list renders.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoIndexInfo {
    pub name: String,
    /// `field: direction` pairs in index order — numbers rendered as text,
    /// string types (`text`, `2dsphere`) verbatim, like `default_index_name`.
    pub keys: Vec<(String, String)>,
    pub is_primary: bool,
    pub unique: bool,
    pub sparse: bool,
    pub expire_after_seconds: Option<i64>,
    /// From collStats `indexSizes`; `None` when stats are unavailable.
    pub size_bytes: Option<i64>,
}

/// #2092: one tree row's stats — `None` when collStats failed for it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCollectionStat {
    pub name: String,
    pub count: Option<i64>,
    pub size: Option<i64>,
}

/// #2092: `listIndexes` output → the wire row.
fn index_info(model: &mongodb::IndexModel) -> MongoIndexInfo {
    let keys: Vec<(String, String)> = model
        .keys
        .iter()
        .map(|(key, value)| (key.clone(), direction_text(value)))
        .collect();
    let is_primary = keys.len() == 1 && keys[0].0 == "_id";
    let options = model.options.as_ref();
    MongoIndexInfo {
        name: options.and_then(|o| o.name.clone()).unwrap_or_default(),
        keys,
        is_primary,
        unique: options.and_then(|o| o.unique).unwrap_or(false),
        sparse: options.and_then(|o| o.sparse).unwrap_or(false),
        expire_after_seconds: options
            .and_then(|o| o.expire_after)
            .map(|d| d.as_secs() as i64),
        size_bytes: None,
    }
}

/// #2092: the driver's `update_name` shape for a client-computed default —
/// `field_1_field2_1`, string types verbatim (`field_text`).
fn default_index_name(keys: &Document) -> String {
    let parts: Vec<String> = keys
        .iter()
        .map(|(key, value)| format!("{key}_{}", direction_text(value)))
        .collect();
    if parts.is_empty() {
        "new_index".to_owned()
    } else {
        parts.join("_")
    }
}

/// #2092: one index-key direction as display text — numbers rendered,
/// string types (`text`, `2dsphere`) verbatim. Shared by the computed
/// default name and the list wire so both render identically.
fn direction_text(value: &Bson) -> String {
    match value {
        Bson::Int32(n) => n.to_string(),
        Bson::Int64(n) => n.to_string(),
        Bson::Double(n) => n.to_string(),
        Bson::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// #2092: the index keys JSON in field order — serde_json runs with
/// `preserve_order` (#2092), so a compound key stays `{b, a}`, not `{a, b}`.
/// #2092: a collStats number — servers answer `count`/`size`/indexSizes
/// as Int32, Int64 or Double depending on version, so try each before
/// blanking the cell.
fn numeric_i64(document: &Document, key: &str) -> Option<i64> {
    document
        .get_i64(key)
        .ok()
        .or_else(|| document.get_i32(key).ok().map(i64::from))
        .or_else(|| document.get_f64(key).ok().map(|v| v as i64))
}

fn keys_document(json: &str) -> ConnectionResult<Document> {
    let value: JsonValue = serde_json::from_str(json.trim()).map_err(|e| {
        ConnectionError::invalid_config(format!("invalid mongo index keys JSON: {e}"))
    })?;
    Bson::try_from(value)
        .map_err(|e| {
            ConnectionError::invalid_config(format!("mongo index keys must be Extended JSON: {e}"))
        })?
        .as_document()
        .cloned()
        .ok_or_else(|| ConnectionError::invalid_config("mongo index keys must be an object"))
}

/* ── #2091: the MQL console's wire contract ─────────────────────────── */

/// Flutter's console find default (`limit: command.limit ?? 100` in
/// `mongo_query_executor.dart`) — the explorer's 1000 is its own.
const CONSOLE_FIND_LIMIT: i64 = 100;

/// One parsed MQL statement — the webview parser's output
/// (`src/ui/mongo/mqlParser.ts`, Flutter `mql_parser.dart` parity).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqlStatement {
    pub method: MqlMethod,
    #[serde(default)]
    pub collection: Option<String>,
    #[serde(default)]
    pub filter: Option<JsonValue>,
    #[serde(default)]
    pub projection: Option<JsonValue>,
    #[serde(default)]
    pub sort: Option<JsonValue>,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub skip: Option<i64>,
    #[serde(default)]
    pub pipeline: Option<Vec<JsonValue>>,
    #[serde(default)]
    pub document: Option<JsonValue>,
    #[serde(default)]
    pub documents: Option<Vec<JsonValue>>,
    #[serde(default)]
    pub update: Option<JsonValue>,
    #[serde(default)]
    pub upsert: bool,
    #[serde(default)]
    pub command_map: Option<JsonValue>,
    /// The statement text — the parser's own error surface keeps it; the
    /// executor never reads it.
    #[serde(default)]
    pub raw_text: String,
}

/// `MqlMethod` on the wire — camelCase, `mql_parser.dart`'s enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MqlMethod {
    Find,
    FindOne,
    Count,
    CountDocuments,
    Aggregate,
    InsertOne,
    InsertMany,
    UpdateOne,
    UpdateMany,
    DeleteOne,
    DeleteMany,
    Drop,
    Stats,
    RunCommand,
    GetCollectionNames,
    Unknown,
}

/// The executor's reply — Flutter `MongoQueryResult` on the wire: each
/// document as JSON text (relaxed Extended JSON, `Int64` tagged — the
/// #2090 contract), plus the human summary and the elapsed milliseconds.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoMqlResult {
    pub documents: Vec<String>,
    pub summary: String,
    pub is_mutation: bool,
    pub elapsed_ms: u128,
}

/// `command.collection ?? defaultCollection` with the per-method refusal
/// Flutter throws when neither names one.
fn statement_collection(
    statement: &MqlStatement,
    default_collection: Option<&str>,
    verb: &str,
) -> ConnectionResult<String> {
    let named = statement
        .collection
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let fallback = default_collection
        .map(str::trim)
        .filter(|name| !name.is_empty());
    match named.or(fallback) {
        Some(name) => Ok(name.to_owned()),
        None => Err(ConnectionError::invalid_config(format!(
            "{verb}() requires a target collection"
        ))),
    }
}

/// A statement field → BSON through the shared guard (the same gate the
/// explorer's filter and the MCP tools use, #2090/#2097). The FILTER is
/// what the user typed, so it gets the hex-`_id` wrap; every other field
/// keeps its literal type.
fn statement_doc(
    value: Option<&JsonValue>,
    what: &str,
    wrap_hex_id: bool,
) -> ConnectionResult<Document> {
    match value {
        Some(value) => {
            mongo_guard(value, what)?;
            bson_of_value(value, wrap_hex_id)?
                .as_document()
                .cloned()
                .ok_or_else(|| {
                    ConnectionError::invalid_config(format!("mongo {what} must be an object"))
                })
        }
        None => Ok(Document::new()),
    }
}

/// A constructed result document as JSON text — the `documents` wire is
/// JSON text like the driver's own.
fn json_text(value: &JsonValue) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

const MONGO_BANNED_OPERATORS: [&str; 3] = ["$where", "$function", "$accumulator"];
const MONGO_MAX_DEPTH: usize = 12;
const MONGO_MAX_KEYS: usize = 500;

/// Stable rule ids for typed IPC / future audit logs — mirrors
/// `SqlGuardRule` (#2708 #4): the refusal rule travels as a type, not as
/// prose the activity logger reverse-parses with `contains()`. The strings
/// are the Flutter `McpMongoRefusal` ids (wire parity).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MongoGuardRule {
    /// The guard's argument was not a JSON object.
    NotADocument,
    /// Nested past [`MONGO_MAX_DEPTH`].
    TooDeep,
    /// Past [`MONGO_MAX_KEYS`] fields (or array items).
    TooLarge,
    /// `$where` / `$function` / `$accumulator` — a JS operator inside a
    /// document.
    JsOperator,
    /// `mapReduce` / `eval` / `group` / `where` — the command NAME is the
    /// JS (`refuse_command_js`). Distinct from [`MongoGuardRule::JsOperator`]:
    /// the old prose codec attributed both to one id.
    CommandJs,
}

impl MongoGuardRule {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotADocument => "mongo_not_a_document",
            Self::TooDeep => "mongo_too_deep",
            Self::TooLarge => "mongo_too_large",
            Self::JsOperator => "mongo_js_operator",
            Self::CommandJs => "mongo_js_command",
        }
    }
}

impl serde::Serialize for MongoGuardRule {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

/// Flutter `McpMongoGuard.refusal` parity: server-side JavaScript, documents
/// nested past [`MONGO_MAX_DEPTH`] and beyond [`MONGO_MAX_KEYS`] fields are
/// refused before the query document reaches the server.
pub fn mongo_guard(value: &serde_json::Value, what: &str) -> Result<(), ConnectionError> {
    if !value.is_object() {
        return Err(ConnectionError::mongo_guard(
            MongoGuardRule::NotADocument,
            format!("{what} must be a JSON object."),
        ));
    }
    fn walk(
        value: &serde_json::Value,
        depth: usize,
        keys: &mut usize,
        what: &str,
    ) -> Result<(), ConnectionError> {
        if depth > MONGO_MAX_DEPTH {
            return Err(ConnectionError::mongo_guard(
                MongoGuardRule::TooDeep,
                format!("{what} is nested more than {MONGO_MAX_DEPTH} levels deep."),
            ));
        }
        match value {
            serde_json::Value::Object(map) => {
                for (key, inner) in map {
                    *keys += 1;
                    if *keys > MONGO_MAX_KEYS {
                        return Err(ConnectionError::mongo_guard(
                            MongoGuardRule::TooLarge,
                            format!("{what} has more than {MONGO_MAX_KEYS} fields."),
                        ));
                    }
                    if MONGO_BANNED_OPERATORS.contains(&key.as_str()) {
                        return Err(ConnectionError::mongo_guard(
                            MongoGuardRule::JsOperator,
                            format!(
                                "{key} runs JavaScript on the server and is not allowed. \
                                 Use plain comparison operators ($eq, $gt, $in, ...)."
                            ),
                        ));
                    }
                    walk(inner, depth + 1, keys, what)?;
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    // A huge `$in` list is as heavy as as many keys.
                    *keys += 1;
                    if *keys > MONGO_MAX_KEYS {
                        return Err(ConnectionError::mongo_guard(
                            MongoGuardRule::TooLarge,
                            format!("{what} has more than {MONGO_MAX_KEYS} fields or list items."),
                        ));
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

/// Commands whose NAME is the JavaScript — [`mongo_guard`] refuses the
/// `$`-prefixed operators inside documents, but a command document like
/// `{mapReduce: "coll", map: "function…", reduce: "function…"}` carries
/// its JS under plain keys. The console's runCommand arm refuses these
/// before the driver does (#2448 security review).
const MONGO_JS_COMMANDS: [&str; 4] = ["mapReduce", "eval", "group", "where"];

fn refuse_command_js(command: &Document) -> ConnectionResult<()> {
    for name in MONGO_JS_COMMANDS {
        if command.contains_key(name) {
            return Err(ConnectionError::mongo_guard(
                MongoGuardRule::CommandJs,
                format!(
                    "{name} runs JavaScript on the server and is not allowed. \
                     Use plain commands (find, aggregate, count, ...)."
                ),
            ));
        }
    }
    // `explain` WRAPS a command — `{explain: {mapReduce: …}}` hides the JS
    // one level down, so the wrapped document gets the same check
    // (#2448 security review, parser/validator differential).
    if let Some(Bson::Document(inner)) = command.get("explain") {
        return refuse_command_js(inner);
    }
    Ok(())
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
    pub ssl_mode: Option<super::ssl::SslMode>,
}

/// #2415: the canonical ssl mode → the driver's TLS option. Every mode
/// but `disable` raises TLS with the system trust store (the driver has
/// no per-mode vocabulary — shortcut documented in `ssl::session_tls`);
/// `None` keeps the driver default, so a pasted `tls=true` URI still
/// applies.
fn tls_option(ssl_mode: Option<super::ssl::SslMode>) -> Option<Tls> {
    ssl_mode.map(|mode| {
        if super::ssl::session_tls(mode) {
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

    // #2454: handed off — Test Connection calls this from a tauri worker
    // whose entered context panicked plain `block_on` (#2267 pattern).
    // The hand-off future must own its captures ('static), so the ssl mode
    // and the ping's client clone move in; `params` and `client` outlive it.
    // SslMode is Copy — the hand-off future takes it by value (#2708 #7).
    let ssl_mode = params.ssl_mode;
    let client = runtime::block_on_handed_off(async move {
        let mut opts = ClientOptions::parse(&uri)
            .await
            .map_err(|e| ConnectionError::invalid_config(format!("invalid mongo uri: {e}")))?;
        opts.server_selection_timeout = Some(Duration::from_secs(8));
        opts.connect_timeout = Some(Duration::from_secs(8));
        // #2415: the session-layer TLS intent (canonical ssl mode) lands
        // here — after the URI parse so a mode always beats the scheme
        // default, and `None` keeps whatever the URI carried.
        if let Some(tls) = tls_option(ssl_mode) {
            opts.tls = Some(tls);
        }
        Client::with_options(opts)
            .map_err(|e| ConnectionError::driver(DriverKind::Mongo, e.to_string()))
    })?;

    let ping_client = client.clone();
    runtime::block_on_handed_off(async move {
        ping_client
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

    /// #2448 security review: the runCommand JS gate — a command whose
    /// NAME is JavaScript (mapReduce and friends) is refused even though
    /// the guard's banned list only knows `$`-prefixed operators. Pure.
    #[test]
    fn run_command_refuses_js_command_names() {
        let refusal = refuse_command_js(&doc! {
            "mapReduce": "probe",
            "map": "function () { emit(this.k, 1); }",
            "reduce": "function (k, vals) { return vals.length; }"
        })
        .expect_err("mapReduce is refused")
        .to_string();
        assert!(refusal.contains("JavaScript"), "{refusal}");

        for js in ["eval", "group", "where"] {
            let mut command = Document::new();
            command.insert(js, Bson::String("x".to_owned()));
            assert!(refuse_command_js(&command).is_err(), "{js} is refused");
        }
        // Plain commands pass.
        let find = doc! { "find": "probe", "filter": doc! {} };
        assert!(refuse_command_js(&find).is_ok());
        assert!(refuse_command_js(&doc! { "count": "probe" }).is_ok());

        // `explain` wraps a command — the JS name one level down is refused
        // too (the parser/validator differential, #2448 security review).
        assert!(refuse_command_js(&doc! {
            "explain": doc! { "mapReduce": "probe", "map": "function () {}" }
        })
        .is_err());
        assert!(refuse_command_js(&doc! {
            "explain": doc! { "find": "probe" }
        })
        .is_ok());
    }

    /// #2097: the Mongo guard refusals — server-side JavaScript, a filter
    /// nested past the depth cap, a document with too many fields, and a
    /// non-object at the top. Pure: no live server.
    #[test]
    fn mongo_guard_refuses_js_depth_and_size() {
        let refusal = mongo_guard(&json!({ "$where": "this.age > 21" }), "filter")
            .expect_err("a $where filter is refused");
        // #2708 #4: the rule travels TYPED — no prose reverse-parse.
        assert!(
            matches!(
                refusal,
                ConnectionError::MongoGuard {
                    rule: MongoGuardRule::JsOperator,
                    ..
                }
            ),
            "{refusal:?}"
        );
        assert!(refusal.to_string().contains("JavaScript"));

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
        use super::super::ssl::SslMode;
        assert_eq!(tls_option(None), None);
        assert_eq!(tls_option(Some(SslMode::Disable)), Some(Tls::Disabled));
        for mode in [
            SslMode::Prefer,
            SslMode::Require,
            SslMode::VerifyCa,
            SslMode::VerifyFull,
        ] {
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
        live_mql_console(&session);
        live_indexes_and_tree(&session);
        session.disconnect().unwrap();
    }

    /// #2092: the client-computed default name mirrors the driver's
    /// `update_name`: `field_1_field2_1`, string types verbatim.
    #[test]
    fn default_index_name_matches_the_driver_shape() {
        let keys = keys_document(r#"{"email":1,"score":-1}"#).unwrap();
        assert_eq!(default_index_name(&keys), "email_1_score_-1");
        let text = keys_document(r#"{"bio":"text"}"#).unwrap();
        assert_eq!(default_index_name(&text), "bio_text");
        // The order the dialog built survives: `{tier, score}` stays `{tier, score}`.
        let compound = keys_document(r#"{"tier":1,"score":1}"#).unwrap();
        assert_eq!(default_index_name(&compound), "tier_1_score_1");
    }

    /// #2092: index manager + tree stats — the seeded `email_1` unique
    /// index on `users`, a scratch create/TTL/drop round trip, and the
    /// collStats counts the tree renders.
    fn live_indexes_and_tree(session: &MongoSession) {
        let indexes = session.list_indexes("querya", "users").unwrap();
        let primary = indexes
            .iter()
            .find(|i| i.is_primary)
            .expect("primary index");
        assert_eq!(primary.name, "_id_");
        let email = indexes
            .iter()
            .find(|i| i.name == "email_1")
            .expect("seeded email index");
        assert!(email.unique, "the seed creates email unique");
        assert_eq!(email.keys, vec![("email".to_owned(), "1".to_owned())]);

        // Scratch database: create → index → TTL → drop.
        const DB: &str = "index_probe_db";
        session.create_collection(DB, "probe").unwrap();
        let name = session
            .create_index(
                DB,
                "probe",
                r#"{"score":1,"tier":1}"#,
                None,
                false,
                false,
                None,
            )
            .unwrap();
        assert_eq!(name, "score_1_tier_1");
        let ttl = session
            .create_index(
                DB,
                "probe",
                r#"{"seenAt":1}"#,
                Some("seen_ttl"),
                true,
                false,
                Some(3600),
            )
            .unwrap();
        assert_eq!(ttl, "seen_ttl");
        let created = session.list_indexes(DB, "probe").unwrap();
        let seen = created.iter().find(|i| i.name == "seen_ttl").unwrap();
        assert_eq!(seen.expire_after_seconds, Some(3600));
        assert!(seen.unique);

        session.drop_index(DB, "probe", "score_1_tier_1").unwrap();
        assert!(session.drop_index(DB, "probe", "_id_").is_err());
        let after = session.list_indexes(DB, "probe").unwrap();
        assert!(!after.iter().any(|i| i.name == "score_1_tier_1"));

        // The tree's counts: the seeded users collection.
        let stats = session.collection_stats("querya").unwrap();
        let users = stats.iter().find(|s| s.name == "users").unwrap();
        assert_eq!(users.count, Some(100));

        session.drop_collection(DB, "probe").unwrap();
        let cols = session.list_collections(DB).unwrap();
        assert!(!cols.contains(&"probe".to_owned()));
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
        // #2458: a collection with EXACTLY `limit` documents stays
        // untruncated (#2031 semantics); one fewer request does truncate.
        let exact = session
            .find("querya", "users", None, None, Some(100), None)
            .unwrap();
        assert_eq!(exact.documents.len(), 100);
        assert!(!exact.truncated, "exactly-limit stays untruncated");
        let over = session
            .find("querya", "users", None, None, Some(99), None)
            .unwrap();
        assert_eq!(over.documents.len(), 99);
        assert!(over.truncated);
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

    /// #2091: the MQL console's executor — the statement round trip on a
    /// scratch collection: insertMany → find/findOne/count → update →
    /// aggregate → delete → drop, plus a runCommand. Flutter's
    /// `DefaultMongoQueryExecutor` is the shape being mirrored.
    fn live_mql_console(session: &MongoSession) {
        let parse =
            |raw: &str| serde_json::from_str::<MqlStatement>(raw).expect("the statement parses");
        let run = |statement: &MqlStatement| {
            session
                .execute_mql("querya", Some("mql_probe"), statement)
                .expect("the statement executes")
        };

        let inserted = run(&parse(
            r#"{"method":"insertMany","collection":"mql_probe",
                 "documents":[{"name":"a","score":1},{"name":"b","score":2}]}"#,
        ));
        assert!(inserted.is_mutation);
        assert_eq!(inserted.summary, "Inserted 2 documents");

        let found = run(&parse(
            r#"{"method":"find","collection":"mql_probe","filter":{"name":"a"}}"#,
        ));
        assert_eq!(found.summary, "Fetched 1 documents");
        assert!(
            found.documents[0].contains(r#""name":"a""#),
            "{}",
            found.documents[0]
        );

        // The console's sort + limit + skip fields reach the driver.
        let sorted = run(&parse(
            r#"{"method":"find","collection":"mql_probe",
                 "sort":{"score":-1},"limit":1}"#,
        ));
        assert_eq!(sorted.documents.len(), 1);
        assert!(
            sorted.documents[0].contains(r#""name":"b""#),
            "{}",
            sorted.documents[0]
        );

        let one = run(&parse(
            r#"{"method":"findOne","collection":"mql_probe","filter":{"name":"b"}}"#,
        ));
        assert_eq!(one.summary, "Fetched 1 document");

        let counted = run(&parse(
            r#"{"method":"countDocuments","collection":"mql_probe"}"#,
        ));
        assert_eq!(counted.summary, "Count: 2");

        let updated = run(&parse(
            r#"{"method":"updateOne","collection":"mql_probe",
                 "filter":{"name":"a"},"update":{"$set":{"score":10}}}"#,
        ));
        assert_eq!(updated.summary, "Updated successfully");

        let updated_many = run(&parse(
            r#"{"method":"updateMany","collection":"mql_probe",
                 "filter":{},"update":{"$set":{"score":100}}}"#,
        ));
        assert_eq!(updated_many.summary, "Updated 2 documents");

        let aggregated = run(&parse(
            r#"{"method":"aggregate","collection":"mql_probe",
                 "pipeline":[{"$match":{"score":100}},{"$count":"matched"}]}"#,
        ));
        assert!(
            aggregated.summary.starts_with("Pipeline returned"),
            "{}",
            aggregated.summary
        );

        // The stats command's reply is the wire's EJSON text like any
        // document's; the summary is Flutter's fixed copy.
        let stats = run(&parse(r#"{"method":"stats","collection":"mql_probe"}"#));
        assert_eq!(stats.summary, "Collection stats retrieved");
        assert!(!stats.documents.is_empty());

        let pinged = run(&parse(r#"{"method":"runCommand","commandMap":{"ping":1}}"#));
        assert!(
            pinged.summary.starts_with("Command executed in"),
            "{}",
            pinged.summary
        );

        let named = session.list_collections("querya").unwrap();
        assert!(named.iter().any(|c| c == "mql_probe"), "{named:?}");

        let deleted_one = run(&parse(
            r#"{"method":"deleteOne","collection":"mql_probe","filter":{"name":"a"}}"#,
        ));
        assert_eq!(deleted_one.summary, "Deleted 1 document");
        let deleted_many = run(&parse(
            r#"{"method":"deleteMany","collection":"mql_probe","filter":{}}"#,
        ));
        assert_eq!(deleted_many.summary, "Deleted 1 documents");

        let dropped = run(&parse(r#"{"method":"drop","collection":"mql_probe"}"#));
        assert!(dropped.summary.contains("dropped"), "{}", dropped.summary);
    }

    /// #2091: the parser's statement JSON deserializes into the executor's
    /// contract — camelCase methods, absent optionals defaulted, the
    /// parser's `rawText` ignored. Pure: no live server.
    #[test]
    fn mql_statements_deserialize_from_parser_json() {
        let statement: MqlStatement = serde_json::from_str(
            r#"{"method":"find","collection":"users","filter":{"role":"admin"},
                 "sort":{"name":1},"projection":{"role":1},"limit":2,"skip":4,
                 "rawText":"db.users.find({ role: 'admin' }).limit(2)"}"#,
        )
        .unwrap();
        assert_eq!(statement.method, MqlMethod::Find);
        assert_eq!(statement.collection.as_deref(), Some("users"));
        assert_eq!(statement.limit, Some(2));
        assert_eq!(statement.skip, Some(4));
        assert!(statement.filter.is_some());
        assert!(statement.sort.is_some());
        assert!(statement.projection.is_some());

        // The wire's camelCase method names, and a bare statement's absent
        // optionals.
        for (method, expected) in [
            ("findOne", MqlMethod::FindOne),
            ("countDocuments", MqlMethod::CountDocuments),
            ("insertMany", MqlMethod::InsertMany),
            ("updateMany", MqlMethod::UpdateMany),
            ("deleteOne", MqlMethod::DeleteOne),
            ("runCommand", MqlMethod::RunCommand),
            ("getCollectionNames", MqlMethod::GetCollectionNames),
            ("stats", MqlMethod::Stats),
        ] {
            let statement: MqlStatement =
                serde_json::from_str(&format!(r#"{{"method":"{method}"}}"#)).unwrap();
            assert_eq!(statement.method, expected);
            assert!(statement.collection.is_none());
            assert!(!statement.upsert);
        }
    }

    /// #2091: `command.collection ?? defaultCollection` — the per-method
    /// refusal names the method, and the fallback answers when the
    /// statement names nothing. Pure: no live server.
    #[test]
    fn statement_collection_falls_back_and_refuses() {
        let statement: MqlStatement =
            serde_json::from_str(r#"{"method":"aggregate","pipeline":[]}"#).unwrap();
        let refusal = statement_collection(&statement, None, "aggregate")
            .expect_err("no collection anywhere")
            .to_string();
        assert!(
            refusal.contains("aggregate() requires a target collection"),
            "{refusal}"
        );
        assert_eq!(
            statement_collection(&statement, Some("users"), "aggregate").unwrap(),
            "users"
        );
        // The statement's own collection wins over the fallback.
        let named: MqlStatement =
            serde_json::from_str(r#"{"method":"find","collection":"orders"}"#).unwrap();
        assert_eq!(
            statement_collection(&named, Some("users"), "find").unwrap(),
            "orders"
        );
    }

    /// #2091: the console's filters go through the shared guard — a
    /// `$where` statement filter is refused like the explorer's. Pure.
    #[test]
    fn statement_documents_share_the_guard() {
        let refusal = statement_doc(Some(&json!({ "$where": "this.age > 21" })), "filter", true)
            .expect_err("a $where filter is refused")
            .to_string();
        assert!(refusal.contains("JavaScript"), "{refusal}");
        // The user-typed filter still gets the hex-`_id` wrap.
        let wrapped = statement_doc(
            Some(&json!({ "_id": "507f1f77bcf86cd799439011" })),
            "filter",
            true,
        )
        .unwrap();
        assert!(matches!(wrapped.get("_id"), Some(Bson::ObjectId(_))));
        let literal = statement_doc(
            Some(&json!({ "_id": "507f1f77bcf86cd799439011" })),
            "filter",
            false,
        )
        .unwrap();
        assert!(matches!(literal.get("_id"), Some(Bson::String(_))));
        // An absent field is the empty document, never an error.
        assert!(statement_doc(None, "filter", true).unwrap().is_empty());
    }
}
