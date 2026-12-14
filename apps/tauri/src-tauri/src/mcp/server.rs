//! MCP tools: `list_connections` and `run_query` over the live ConnectionManager.

use crate::connection::{
    assert_read_only, database_id, schema_id, ConnectionError, ConnectionId, ConnectionManager,
    ConnectionRegistry, DriverKind, QueryEvent, SqlObjectKind, SqlObjectNode,
};
use rmcp::handler::server::wrapper::Parameters;
use rmcp::handler::server::ServerHandler;
use rmcp::model::{CallToolResult, ContentBlock, Implementation, ServerCapabilities, ServerConfig};
use rmcp::{schemars, tool, tool_handler, tool_router};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const MCP_MAX_ROWS: usize = 1000;
/// Per-cell byte cap (#2027): rows were already capped, but a single 50 MB
/// TEXT/BLOB cell became a 50 MB pretty-JSON tools/call. Oversized strings
/// are cut with a marker; 4 KiB per cell keeps the worst case (1000 × 4 KiB)
/// sane for an LLM payload.
const MCP_MAX_CELL_BYTES: usize = 4096;
const MCP_CELL_TRUNCATION_MARK: &str = "…(truncated)";

/// Cut oversized string cells in place; returns whether anything was cut
/// (#2027). Truncation lands on a character boundary so multi-byte text
/// stays valid.
fn cap_cell_bytes(rows: &mut [Vec<Box<serde_json::value::RawValue>>]) -> bool {
    let mut truncated = false;
    for row in rows.iter_mut() {
        for cell in row.iter_mut() {
            // #2292 R11: the cells arrive as raw JSON (the batch already
            // was serialized once) — the cheap length gate means only
            // cells that can exceed the cap pay for a parse.
            if cell.get().len() <= MCP_MAX_CELL_BYTES {
                continue;
            }
            let Ok(mut v) = serde_json::from_str::<serde_json::Value>(cell.get()) else {
                continue;
            };
            if let serde_json::Value::String(s) = &mut v {
                if s.len() > MCP_MAX_CELL_BYTES {
                    let keep = MCP_MAX_CELL_BYTES - MCP_CELL_TRUNCATION_MARK.len();
                    let mut end = keep;
                    while end > 0 && !s.is_char_boundary(end) {
                        end -= 1;
                    }
                    *s = format!("{}{MCP_CELL_TRUNCATION_MARK}", &s[..end]);
                    truncated = true;
                    *cell = serde_json::value::RawValue::from_string(
                        serde_json::to_string(&v).expect("capped cell is valid JSON"),
                    )
                    .expect("capped cell is valid JSON");
                }
            }
        }
    }
    truncated
}

#[derive(Clone)]
pub struct QueryaMcpServer {
    registry: Arc<ConnectionRegistry>,
    tool_router: rmcp::handler::server::router::tool::ToolRouter<Self>,
}

impl QueryaMcpServer {
    pub fn new(registry: Arc<ConnectionRegistry>) -> Self {
        Self {
            registry,
            tool_router: Self::tool_router(),
        }
    }

    /// Every table/view/matview node of a connection — scoped to the
    /// connection's own database (run_query parity: an MCP call never
    /// reaches another database), descending through the intermediate
    /// levels (sqlite is schema → tables; pg is database → "Schemas (N)"
    /// group → schema → folder → tables; mysql is database-schema →
    /// tables; the Extension/Foreign-data tool rows are leaves).
    ///
    /// Cost model (#2372 review): every `list_children` is one catalog
    /// scan — the same lazy per-node cost the UI tree pays on expansion;
    /// there is no provider-side cache that could go stale across Refresh.
    /// A subtree that fails to list is skipped with a note instead of
    /// poisoning the whole call; a failing ROOT reports, so a dead
    /// connection errors instead of listing nothing.
    fn table_nodes(&self, id: &ConnectionId) -> Result<Vec<SqlObjectNode>, String> {
        if !self.registry.is_connected(id) {
            return Err(format!("connection not found or not connected: {id}"));
        }
        // The database dimension exists on pg (Database nodes at the root,
        // relations carry their database) and on mysql (the root Schema
        // nodes ARE the server's databases); sqlite is a single file.
        // mysql compares its identifiers case-insensitively (the database
        // collation), pg does not.
        let (own_database, mysql_names) = match self
            .registry
            .with_postgres(id, |s| Ok(s.database().to_owned()))
        {
            Ok(database) => (Some(database), false),
            Err(_) => match self
                .registry
                .with_mysql(id, |s| Ok(s.database().to_owned()))
            {
                Ok(database) => (Some(database), true),
                Err(_) => (None, false),
            },
        };
        let same_db = |a: &str, b: &str| {
            if mysql_names {
                a.eq_ignore_ascii_case(b)
            } else {
                a == b
            }
        };
        // A root that does not expose the own database (pg hides template
        // databases; a catalog hiccup can hide anything) descends into it
        // by its node id directly — the trees list any database's
        // children, exposed roots or not — instead of widening the walk to
        // every database and silently losing the own one.
        let mut direct_root: Option<String> = None;
        if let Some(own) = own_database.as_deref() {
            let roots = self
                .registry
                .list_children(id, None)
                .map_err(|e| e.to_string())?;
            if !roots.iter().any(|node| same_db(&node.name, own)) {
                eprintln!(
                    "mcp schema walk: {own} is not in the root listing — \
                     descending into it directly"
                );
                direct_root = Some(if mysql_names {
                    schema_id(DriverKind::Mysql, None, own)
                } else {
                    database_id(DriverKind::Postgres, own)
                });
            }
        }
        let mut out = Vec::new();
        let mut stack: Vec<Option<String>> = vec![None];
        if let Some(direct) = direct_root.clone() {
            stack.push(Some(direct));
        }
        while let Some(parent) = stack.pop() {
            let children = match self.registry.list_children(id, parent.as_deref()) {
                Ok(children) => children,
                Err(e) if parent.is_none() => return Err(e.to_string()),
                Err(e) => {
                    eprintln!("mcp schema walk: skipping {parent:?}: {e}");
                    continue;
                }
            };
            for node in children {
                match node.kind {
                    SqlObjectKind::Table
                    | SqlObjectKind::View
                    | SqlObjectKind::MaterializedView => {
                        // The database filter applies where the tree
                        // carries one (pg only); flat trees (sqlite/mysql)
                        // were scoped at their root level already.
                        let scoped = match node.database.as_deref() {
                            Some(d) => own_database.as_deref().is_none_or(|own| d == own),
                            None => true,
                        };
                        if scoped {
                            out.push(node);
                        }
                    }
                    // The root's top-level nodes are the scoping level:
                    // pg's databases, mysql's per-database Schema rows,
                    // matched with the driver's own case semantics. With
                    // a direct fallback the own database is reached by
                    // its node id, and no root node is in scope.
                    SqlObjectKind::Database | SqlObjectKind::Schema if parent.is_none() => {
                        let keep = match own_database.as_deref() {
                            Some(own) => same_db(&node.name, own),
                            None => true,
                        };
                        if keep && direct_root.is_none() {
                            stack.push(Some(node.id));
                        }
                    }
                    SqlObjectKind::Database
                    | SqlObjectKind::Schema
                    | SqlObjectKind::Schemas
                    | SqlObjectKind::Folder => stack.push(Some(node.id)),
                    _ => {}
                }
            }
        }
        Ok(out)
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct ConnectionArgs {
    /// Connection id from `list_connections`.
    connection_id: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct TableArgs {
    /// Connection id from `list_connections`.
    connection_id: String,
    /// Table name from `list_tables`.
    table: String,
    /// Schema from `list_tables` — disambiguates same-named relations
    /// under several schemas (pg/mysql); omit to take the first match.
    #[serde(default)]
    schema: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RunQueryArgs {
    /// Connection id from `list_connections`.
    connection_id: String,
    /// Single read-only SQL statement.
    sql: String,
}

#[derive(Debug, Serialize)]
struct McpTableInfo {
    name: String,
    /// The schema the relation lives in when the tree knows one (sqlite:
    /// `main`); lets `describe_table` resolve a same-named relation.
    #[serde(skip_serializing_if = "Option::is_none")]
    schema: Option<String>,
    /// The pg database the relation belongs to (#2109 tree level).
    #[serde(skip_serializing_if = "Option::is_none")]
    database: Option<String>,
    /// `"view"` / `"materialized_view"`; plain tables omit the key
    /// (Flutter `McpTableSummary.toJson` parity).
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
}

#[derive(Debug, Serialize)]
struct McpConnectionInfo {
    id: String,
    #[serde(rename = "type")]
    driver: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    database: Option<String>,
}

#[derive(Debug, Serialize)]
struct McpQueryResult {
    columns: Vec<String>,
    /// #2292 R11: each cell stays raw JSON — the batch arrives
    /// pre-serialized (#2043) and the tool result serializes verbatim
    /// instead of through a Value tree.
    rows: Vec<Vec<Box<serde_json::value::RawValue>>>,
    row_count: u64,
    truncated: bool,
    /// A cell exceeded [`MCP_MAX_CELL_BYTES`] and was cut (#2027).
    cells_truncated: bool,
}

#[tool_router]
impl QueryaMcpServer {
    #[tool(
        description = "List live SQL connections currently open in Querya Desktop (id, type, name)."
    )]
    fn list_connections(&self) -> Result<CallToolResult, String> {
        let sessions = self.registry.list_sessions().map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for (id, driver) in sessions {
            // Redis/Mongo are not exposed via SQL MCP tools yet.
            if matches!(driver, DriverKind::Redis | DriverKind::Mongo) {
                continue;
            }
            // The driver text is owned BEFORE the label call consumes
            // `driver` (DriverKind lost Copy with Extension(String),
            // #2375).
            let driver_text = driver.as_str().to_owned();
            let (name, database) = connection_label(&self.registry, &id, driver);
            out.push(McpConnectionInfo {
                id: id.as_str().to_owned(),
                driver: driver_text,
                name,
                database,
            });
        }
        ok_json(&out)
    }

    // #2372: the two schema tools the headless MCP check asserts (the full
    // Flutter-parity shapes — column counts, indexes, foreign keys — and
    // the remaining batch are #2097's).
    #[tool(
        description = "List the tables, views and materialized views of a connection's database (name, schema, database; views carry \"kind\")."
    )]
    fn list_tables(
        &self,
        Parameters(args): Parameters<ConnectionArgs>,
    ) -> Result<CallToolResult, String> {
        let id = ConnectionId::from(args.connection_id.trim());
        let tables: Vec<McpTableInfo> = self
            .table_nodes(&id)?
            .iter()
            .map(|n| McpTableInfo {
                name: n.name.clone(),
                schema: n.schema.clone(),
                database: n.database.clone(),
                kind: match n.kind {
                    SqlObjectKind::View => Some("view"),
                    SqlObjectKind::MaterializedView => Some("materialized_view"),
                    _ => None,
                },
            })
            .collect();
        ok_json(&serde_json::json!({ "tables": tables }))
    }

    #[tool(
        description = "Columns (name, data type, nullability, primary key) of a table, view or materialized view. Pass the schema from list_tables when the name exists under several schemas."
    )]
    fn describe_table(
        &self,
        Parameters(args): Parameters<TableArgs>,
    ) -> Result<CallToolResult, String> {
        let id = ConnectionId::from(args.connection_id.trim());
        let nodes = self.table_nodes(&id)?;
        let want_schema = args
            .schema
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let node = nodes
            .iter()
            .find(|n| {
                n.name == args.table.trim()
                    && want_schema.is_none_or(|s| n.schema.as_deref() == Some(s))
            })
            .ok_or_else(|| format!("table not found: {}", args.table.trim()))?;
        let schema = self
            .registry
            .describe_object(&id, &node.id)
            .map_err(|e| e.to_string())?;
        ok_json(&serde_json::json!({
            "name": schema.table_name,
            "columns": schema.columns,
            "primary_keys": schema.primary_keys,
        }))
    }

    #[tool(
        description = "Run a single read-only SQL statement on a live connection. Only SELECT / WITH / VALUES / SHOW / EXPLAIN (no ANALYZE) / DESCRIBE / PRAGMA reads (no assignment)."
    )]
    fn run_query(
        &self,
        Parameters(args): Parameters<RunQueryArgs>,
    ) -> Result<CallToolResult, String> {
        let id = ConnectionId::from(args.connection_id.trim());
        if !self.registry.is_connected(&id) {
            return Err(format!("connection not found or not connected: {id}"));
        }
        let driver = self
            .registry
            .driver_of(&id)
            .ok_or_else(|| format!("connection not found: {id}"))?;
        if matches!(driver, DriverKind::Redis | DriverKind::Mongo) {
            return Err(format!(
                "run_query does not support {} connections",
                driver.as_str()
            ));
        }
        // Read-only gate (#2018): the tool description always promised it,
        // the destructive guard alone let INSERT/UPDATE…WHERE/DDL through.
        assert_read_only(&args.sql, driver).map_err(|e| e.to_string())?;

        // #2267: execute_query may hand the stream to the querya runtime,
        // so the closure is owned + Send — the accumulator lives behind a
        // mutex and the closure holds an Arc clone of it.
        #[derive(Default)]
        struct RunQueryOut {
            columns: Vec<String>,
            rows: Vec<Vec<Box<serde_json::value::RawValue>>>,
            row_count: u64,
            truncated: bool,
            error: Option<String>,
        }
        let out = std::sync::Arc::new(std::sync::Mutex::new(RunQueryOut::default()));
        let sink = std::sync::Arc::clone(&out);

        // read_only: the SQLite stream handle opens without write access,
        // so the database itself is the second gate under assert_read_only
        // (#2026; SQLite-file only — pg/mysql keep the SQL gate, see
        // ConnectionRegistry::execute_query).
        // database: the MCP tool takes a raw SQL statement, not an object
        // id — `None` runs on the connection's own database (#2109).
        self.registry
            .execute_query(
                &id,
                &args.sql,
                Some(MCP_MAX_ROWS),
                false,
                true,
                None,
                move |ev| {
                    let mut out = sink.lock().expect("run_query output mutex");
                    match ev {
                        QueryEvent::Columns { names } => out.columns = names,
                        QueryEvent::Rows {
                            rows: chunk,
                            offset: _,
                        } => {
                            // #2292 R11: parse into raw cells, not a Value
                            // tree — the batch was serialized once at the
                            // stream and the tool result ships it as-is.
                            let parsed: Vec<Vec<Box<serde_json::value::RawValue>>> =
                                serde_json::from_str(chunk.get())
                                    .map_err(|e| ConnectionError::io(e.to_string()))?;
                            out.rows.extend(parsed);
                        }
                        QueryEvent::Done {
                            row_count: n,
                            truncated: t,
                            ..
                        } => {
                            out.row_count = n;
                            out.truncated = t;
                        }
                        QueryEvent::Error { error: err } => out.error = Some(err.to_string()),
                    }
                    Ok(())
                },
            )
            .map_err(|e| e.to_string())?;

        // The closure is consumed by the call above — the Arc has a single
        // strong ref left, so the accumulator comes back by value.
        let out_mutex =
            std::sync::Arc::into_inner(out).expect("run_query output Arc was not uniquely owned");
        let RunQueryOut {
            columns,
            mut rows,
            row_count,
            truncated,
            error,
        } = out_mutex.into_inner().expect("run_query output mutex");

        if let Some(message) = error {
            return Err(message);
        }

        // Per-cell byte cap (#2027): rows are already limited to
        // MCP_MAX_ROWS, but one giant cell must not bloat the payload.
        let cells_truncated = cap_cell_bytes(&mut rows);

        ok_json(&McpQueryResult {
            columns,
            rows,
            row_count,
            truncated,
            cells_truncated,
        })
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for QueryaMcpServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(
                "querya-desktop",
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(
                "Start with list_connections, then run_query for read-only SQL on a live connection.",
            )
    }
}

fn connection_label(
    registry: &ConnectionRegistry,
    id: &ConnectionId,
    driver: DriverKind,
) -> (String, Option<String>) {
    match driver {
        DriverKind::Sqlite => registry
            .with_sqlite(id, |s| Ok((s.path().to_owned(), Some(s.path().to_owned()))))
            .unwrap_or_else(|_| (id.as_str().to_owned(), None)),
        DriverKind::Postgres => registry
            .with_postgres(id, |s| {
                Ok((
                    format!("{}:{}/{}", s.host(), s.port(), s.database()),
                    Some(s.database().to_owned()),
                ))
            })
            .unwrap_or_else(|_| (id.as_str().to_owned(), None)),
        DriverKind::Mysql => registry
            .with_mysql(id, |s| {
                Ok((
                    format!("{}:{}/{}", s.host(), s.port(), s.database()),
                    Some(s.database().to_owned()),
                ))
            })
            .unwrap_or_else(|_| (id.as_str().to_owned(), None)),
        DriverKind::Redis | DriverKind::Mongo => (id.as_str().to_owned(), None),
        // An extension driver exposes no richer label than its id yet.
        DriverKind::Extension(id) => (id, None),
    }
}

fn ok_json<T: Serialize>(value: &T) -> Result<CallToolResult, String> {
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    Ok(CallToolResult::success(vec![ContentBlock::text(text)]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::ConnectionConfig;
    use crate::mcp::endpoint::McpEndpoint;
    use crate::mcp::host::{McpController, McpStatus, MAX_INBOUND_MESSAGE_BYTES, MAX_MCP_SESSIONS};
    use serde_json::json;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpStream;

    #[test]
    fn list_connections_and_run_query_on_sqlite() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }

        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-tools-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("fixture.db");
        let ep_path = dir.join("mcp-endpoint.json");

        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);
                 INSERT INTO items (name) VALUES ('alpha'), ('beta');",
            )
            .unwrap();
        }

        let registry = Arc::new(ConnectionRegistry::new());
        let conn_id = registry
            .connect(ConnectionConfig::Sqlite {
                path: db_path.to_string_lossy().into_owned(),
                id: Some("fixture-sqlite".into()),
                read_only: false,
            })
            .unwrap();
        assert_eq!(conn_id.as_str(), "fixture-sqlite");

        crate::connection::runtime::block_on(async {
            let ctrl = McpController::new(Arc::clone(&registry));
            let status = ctrl
                .start_async(Some(ep_path.clone()))
                .await
                .expect("start");
            let McpStatus::Running { port, .. } = status else {
                panic!("expected running status");
            };
            let endpoint = McpEndpoint::read(&ep_path).unwrap().unwrap();

            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream
                .write_all(format!("{}\n", endpoint.token).as_bytes())
                .await
                .unwrap();

            let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"querya-test","version":"0.0.1"}}}"#;
            stream
                .write_all(format!("{init}\n").as_bytes())
                .await
                .unwrap();
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            reader
                .get_mut()
                .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
                .await
                .unwrap();

            let list = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_connections","arguments":{}}}"#;
            reader
                .get_mut()
                .write_all(format!("{list}\n").as_bytes())
                .await
                .unwrap();
            line.clear();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let list_v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            let text = list_v["result"]["content"][0]["text"].as_str().unwrap();
            assert!(
                text.contains("fixture-sqlite"),
                "list_connections missing fixture: {text}"
            );

            let query = json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "run_query",
                    "arguments": {
                        "connection_id": "fixture-sqlite",
                        "sql": "SELECT name FROM items ORDER BY id"
                    }
                }
            });
            reader
                .get_mut()
                .write_all(format!("{query}\n").as_bytes())
                .await
                .unwrap();
            line.clear();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let qv: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            let qtext = qv["result"]["content"][0]["text"].as_str().unwrap();
            assert!(qtext.contains("alpha") && qtext.contains("beta"), "{qtext}");

            // #2018: the read-only gate rejects writes over MCP.
            let insert = json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "run_query",
                    "arguments": {
                        "connection_id": "fixture-sqlite",
                        "sql": "INSERT INTO items (name) VALUES ('gamma')"
                    }
                }
            });
            reader
                .get_mut()
                .write_all(format!("{insert}\n").as_bytes())
                .await
                .unwrap();
            line.clear();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let iv: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            assert!(
                iv.to_string().contains("read-only"),
                "INSERT was not rejected: {iv}"
            );

            // #2372: the schema tools the headless MCP check asserts.
            let list_tables = json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "list_tables",
                    "arguments": { "connection_id": "fixture-sqlite" }
                }
            });
            reader
                .get_mut()
                .write_all(format!("{list_tables}\n").as_bytes())
                .await
                .unwrap();
            line.clear();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let lv: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            let ltext = lv["result"]["content"][0]["text"].as_str().unwrap();
            assert!(
                ltext.contains("items"),
                "list_tables missing items: {ltext}"
            );

            let describe = json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "describe_table",
                    "arguments": { "connection_id": "fixture-sqlite", "table": "items" }
                }
            });
            reader
                .get_mut()
                .write_all(format!("{describe}\n").as_bytes())
                .await
                .unwrap();
            line.clear();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let dv: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            let dtext = dv["result"]["content"][0]["text"].as_str().unwrap();
            assert!(
                dtext.contains("\"name\"") && dtext.contains("data_type"),
                "describe_table missing the columns: {dtext}"
            );

            let _ = ctrl.stop_async().await;
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2372 review: pg nests its schemas under a "Schemas (N)" group row
    /// and can carry materialized views — the walk must descend through
    /// both levels and collect matviews instead of dropping them. Two
    /// same-named tables under two schemas prove the schema qualifier
    /// `describe_table` takes. Skips without a live postgres.
    #[test]
    fn list_tables_walks_pg_levels_and_matviews() {
        if std::env::var_os("QUERYA_SKIP_PG").is_some() {
            eprintln!("skip pg walk test (QUERYA_SKIP_PG)");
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

        let registry = Arc::new(ConnectionRegistry::new());
        let id = ConnectionId::from("mcp-pg-walk");
        match registry.connect(ConnectionConfig::Postgres {
            host,
            port,
            database: database.clone(),
            user,
            password: Some(password),
            id: Some(id.as_str().to_owned()),
            ssl_mode: None,
        }) {
            Ok(_) => {}
            Err(e) => {
                eprintln!("skip pg walk test: no live postgres on {database}: {e}");
                return;
            }
        }

        // The fixture: two tables named `widget` under two schemas plus a
        // materialized view; dropped again below (best-effort).
        for statement in [
            "DROP SCHEMA IF EXISTS mcp_walk_a CASCADE",
            "DROP SCHEMA IF EXISTS mcp_walk_b CASCADE",
            "CREATE SCHEMA mcp_walk_a",
            "CREATE SCHEMA mcp_walk_b",
            "CREATE TABLE mcp_walk_a.widget (id INTEGER PRIMARY KEY, label TEXT)",
            "CREATE TABLE mcp_walk_b.widget (id TEXT PRIMARY KEY)",
            "CREATE MATERIALIZED VIEW mcp_walk_a.widget_counts AS SELECT count(*) AS total FROM mcp_walk_a.widget",
        ] {
            registry
                .execute_query(&id, statement, None, true, false, None, |_| Ok(()))
                .unwrap_or_else(|e| panic!("DDL `{statement}` failed: {e}"));
        }

        let server = QueryaMcpServer::new(Arc::clone(&registry));
        let text_of = |result: Result<CallToolResult, String>| -> String {
            result
                .expect("tool call")
                .content
                .iter()
                .map(|block| match block {
                    ContentBlock::Text(text) => text.text.clone(),
                    _ => String::new(),
                })
                .collect()
        };

        // The walk finds both widgets (schema-qualified) and the matview.
        let listed = text_of(server.list_tables(Parameters(ConnectionArgs {
            connection_id: id.as_str().to_owned(),
        })));
        let parsed: serde_json::Value = serde_json::from_str(&listed).expect("list_tables JSON");
        let tables = parsed["tables"].as_array().expect("tables array");
        let widgets: Vec<_> = tables.iter().filter(|t| t["name"] == "widget").collect();
        assert_eq!(widgets.len(), 2, "both widget tables: {listed}");
        for schema in ["mcp_walk_a", "mcp_walk_b"] {
            assert!(
                widgets.iter().any(|t| t["schema"] == schema),
                "{schema} qualifier missing: {listed}"
            );
        }
        let matview = tables
            .iter()
            .find(|t| t["name"] == "widget_counts")
            .expect("the materialized view is collected, not dropped");
        assert_eq!(matview["kind"], "materialized_view");
        // The walk stays inside the connection's own database — a server
        // exposing several databases never leaks the others' relations.
        for entry in tables {
            assert_eq!(
                entry["database"],
                json!(database),
                "a foreign database leaked into the listing: {listed}"
            );
        }

        // describe_table resolves a same-named table by its schema.
        let described = text_of(server.describe_table(Parameters(TableArgs {
            connection_id: id.as_str().to_owned(),
            table: "widget".into(),
            schema: Some("mcp_walk_a".into()),
        })));
        assert!(
            described.contains("label"),
            "mcp_walk_a.widget columns: {described}"
        );
        let other = text_of(server.describe_table(Parameters(TableArgs {
            connection_id: id.as_str().to_owned(),
            table: "widget".into(),
            schema: Some("mcp_walk_b".into()),
        })));
        assert!(
            !other.contains("label"),
            "mcp_walk_b.widget has no label column: {other}"
        );

        for statement in [
            "DROP SCHEMA IF EXISTS mcp_walk_a CASCADE",
            "DROP SCHEMA IF EXISTS mcp_walk_b CASCADE",
        ] {
            let _ = registry.execute_query(&id, statement, None, true, false, None, |_| Ok(()));
        }
    }

    /// #2372 review: the own-database gate covers mysql — its root Schema
    /// nodes ARE the server's databases, so a foreign database's tables
    /// never enter the listing (mysql relation nodes carry no database
    /// field; the root gate is what scopes them). Skips without a live
    /// mysql, like the other live tests.
    #[test]
    fn list_tables_scopes_mysql_to_the_own_database() {
        if std::env::var_os("QUERYA_SKIP_MYSQL").is_some() {
            eprintln!("skip mysql walk test (QUERYA_SKIP_MYSQL)");
            return;
        }
        let host = std::env::var("QUERYA_MYSQL_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port: u16 = std::env::var("QUERYA_MYSQL_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(3306);
        let database = std::env::var("QUERYA_MYSQL_DB").unwrap_or_else(|_| "querya".into());
        let user = std::env::var("QUERYA_MYSQL_USER").unwrap_or_else(|_| "querya".into());
        let password = std::env::var("QUERYA_MYSQL_PASSWORD").unwrap_or_else(|_| "querya".into());

        let registry = Arc::new(ConnectionRegistry::new());
        let id = ConnectionId::from("mcp-mysql-walk");
        match registry.connect(ConnectionConfig::Mysql {
            host,
            port,
            database: database.clone(),
            user,
            password: Some(password),
            id: Some(id.as_str().to_owned()),
            ssl_mode: None,
        }) {
            Ok(_) => {}
            Err(e) => {
                eprintln!("skip mysql walk test: no live mysql: {e}");
                return;
            }
        }

        // The fixture lands in the connection's own database — the DDL
        // runs on the session's pool, whose default schema that is.
        for statement in [
            "DROP TABLE IF EXISTS mcp_walk_widget",
            "CREATE TABLE mcp_walk_widget (id INT PRIMARY KEY, label VARCHAR(64))",
        ] {
            registry
                .execute_query(&id, statement, None, true, false, None, |_| Ok(()))
                .unwrap_or_else(|e| panic!("DDL `{statement}` failed: {e}"));
        }

        let server = QueryaMcpServer::new(Arc::clone(&registry));
        let listed = server
            .list_tables(Parameters(ConnectionArgs {
                connection_id: id.as_str().to_owned(),
            }))
            .expect("list_tables")
            .content
            .iter()
            .map(|block| match block {
                ContentBlock::Text(text) => text.text.clone(),
                _ => String::new(),
            })
            .collect::<String>();
        let parsed: serde_json::Value = serde_json::from_str(&listed).expect("list_tables JSON");
        let tables = parsed["tables"].as_array().expect("tables array");
        let widget = tables
            .iter()
            .find(|t| t["name"] == "mcp_walk_widget")
            .expect("the own-database table is listed");
        assert_eq!(widget["schema"], json!(database), "listing: {listed}");
        for entry in tables {
            assert_eq!(
                entry["schema"],
                json!(database),
                "a foreign schema leaked into the listing: {listed}"
            );
        }

        let described = server
            .describe_table(Parameters(TableArgs {
                connection_id: id.as_str().to_owned(),
                table: "mcp_walk_widget".into(),
                schema: Some(database.clone()),
            }))
            .expect("describe_table")
            .content
            .iter()
            .map(|block| match block {
                ContentBlock::Text(text) => text.text.clone(),
                _ => String::new(),
            })
            .collect::<String>();
        assert!(
            described.contains("label"),
            "mcp_walk_widget columns: {described}"
        );

        let _ = registry.execute_query(
            &id,
            "DROP TABLE IF EXISTS mcp_walk_widget",
            None,
            true,
            false,
            None,
            |_| Ok(()),
        );
    }

    /// #2027: oversized string cells are cut with the marker on a character
    /// boundary; small cells and non-strings stay untouched.
    #[test]
    fn cap_cell_bytes_truncates_oversized_strings() {
        let big = "я".repeat(MCP_MAX_CELL_BYTES); // 2-byte chars: the cut must land on a boundary
        let raw = |v: serde_json::Value| -> Box<serde_json::value::RawValue> {
            serde_json::value::RawValue::from_string(serde_json::to_string(&v).unwrap())
                .expect("valid JSON")
        };
        let mut rows = vec![
            vec![raw(serde_json::Value::String(big))],
            vec![
                raw(serde_json::Value::String("short".into())),
                raw(serde_json::Value::Number(5.into())),
                raw(serde_json::Value::Null),
            ],
        ];
        let truncated = cap_cell_bytes(&mut rows);
        assert!(truncated);
        let cut_v: serde_json::Value = serde_json::from_str(rows[0][0].get()).unwrap();
        let cut = cut_v.as_str().unwrap();
        assert!(cut.len() <= MCP_MAX_CELL_BYTES);
        assert!(cut.ends_with(MCP_CELL_TRUNCATION_MARK));
        assert_eq!(rows[1][0].get(), "\"short\"");
        assert_eq!(rows[1][1].get(), "5");
        assert_eq!(rows[1][2].get(), "null");
    }

    fn test_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn start_test_host(
        registry: Arc<ConnectionRegistry>,
        dir: &std::path::Path,
    ) -> (McpController, u16, String) {
        let ep_path = dir.join("mcp-endpoint.json");
        let ctrl = McpController::new(Arc::clone(&registry));
        let status = ctrl
            .start_async(Some(ep_path.clone()))
            .await
            .expect("start");
        let McpStatus::Running { port, .. } = status else {
            panic!("expected running status");
        };
        let endpoint = McpEndpoint::read(&ep_path).unwrap().unwrap();
        (ctrl, port, endpoint.token)
    }

    /// #2027: the host caps concurrent sessions — the extra connection gets
    /// a clean JSON-RPC error instead of an unbounded slot.
    #[test]
    fn session_cap_rejects_the_extra_connection() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }
        let dir = test_dir("caps");
        let registry = Arc::new(ConnectionRegistry::new());
        crate::connection::runtime::block_on(async {
            let (_ctrl, port, token) = start_test_host(Arc::clone(&registry), &dir).await;
            let mut held = Vec::new();
            for _ in 0..MAX_MCP_SESSIONS {
                let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                s.write_all(format!("{token}\n").as_bytes()).await.unwrap();
                held.push(s);
                // Let handle_connection count the slot before the next dial.
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            let mut extra = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            extra
                .write_all(format!("{token}\n").as_bytes())
                .await
                .unwrap();
            let mut reader = BufReader::new(&mut extra);
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            assert!(
                v["error"]["message"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("Too many MCP sessions"),
                "unexpected first line: {line}"
            );
            drop(held);
        });
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2027: one inbound JSON-RPC message over the cap is refused — the
    /// connection closes instead of the host buffering megabytes.
    #[test]
    fn oversized_inbound_message_is_refused() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }
        let dir = test_dir("caps");
        let registry = Arc::new(ConnectionRegistry::new());
        crate::connection::runtime::block_on(async {
            let (_ctrl, port, token) = start_test_host(Arc::clone(&registry), &dir).await;
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream
                .write_all(format!("{token}\n").as_bytes())
                .await
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let huge = "x".repeat(MAX_INBOUND_MESSAGE_BYTES + 64 * 1024);
            reader
                .get_mut()
                .write_all(format!("{huge}\n").as_bytes())
                .await
                .unwrap();
            let mut line = String::new();
            let read = tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
                .await
                .unwrap();
            // The refused message leaves the rest of the line unread on the
            // server side, so the close can surface as a clean EOF *or* a
            // connection reset — both mean "refused".
            match read {
                Ok(0) => {}
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => {}
                other => panic!("expected the refusal, got {other:?} / line {line:?}"),
            }
        });
        let _ = std::fs::remove_dir_all(&dir);
    }
}
