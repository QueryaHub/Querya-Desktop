//! MCP tools: `list_connections` and `run_query` over the live ConnectionManager.

use crate::connection::{
    assert_read_only, ConnectionError, ConnectionId, ConnectionManager, ConnectionRegistry,
    DriverKind, QueryEvent, SqlObjectKind, SqlObjectNode,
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

    /// Every table/view node under a connection: walk the object tree,
    /// descending through the database/schema/folder levels (sqlite is
    /// schema → tables, pg/mysql are database/schema → folder → tables).
    fn table_nodes(&self, id: &ConnectionId) -> Result<Vec<SqlObjectNode>, String> {
        if !self.registry.is_connected(id) {
            return Err(format!("connection not found or not connected: {id}"));
        }
        let mut out = Vec::new();
        let mut stack: Vec<Option<String>> = vec![None];
        while let Some(parent) = stack.pop() {
            for node in self
                .registry
                .list_children(id, parent.as_deref())
                .map_err(|e| e.to_string())?
            {
                match node.kind {
                    SqlObjectKind::Table | SqlObjectKind::View => out.push(node),
                    SqlObjectKind::Database | SqlObjectKind::Schema | SqlObjectKind::Folder => {
                        stack.push(Some(node.id))
                    }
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
    /// `"view"` for views; tables omit the key (Flutter
    /// `McpTableSummary.toJson` parity).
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
        description = "List the tables and views of a connection (name; views carry \"kind\": \"view\")."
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
                kind: (n.kind == SqlObjectKind::View).then_some("view"),
            })
            .collect();
        ok_json(&serde_json::json!({ "tables": tables }))
    }

    #[tool(description = "Columns (name, data type, nullability, primary key) of a table or view.")]
    fn describe_table(
        &self,
        Parameters(args): Parameters<TableArgs>,
    ) -> Result<CallToolResult, String> {
        let id = ConnectionId::from(args.connection_id.trim());
        let nodes = self.table_nodes(&id)?;
        let node = nodes
            .iter()
            .find(|n| n.name == args.table.trim())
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
