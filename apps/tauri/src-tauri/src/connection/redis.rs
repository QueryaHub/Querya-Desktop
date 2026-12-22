//! Redis driver via the official `redis` crate (connect + SCAN / GET / SET).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::url_sanitize::{strip_userinfo, with_password};
use redis::{Client, Commands, Connection, RedisResult, Value};
use serde::{Deserialize, Serialize};
use std::fmt::Write as _;
use std::sync::{Arc, Mutex};

pub struct RedisSession {
    id: ConnectionId,
    host: String,
    port: u16,
    db: u8,
    conn: Arc<Mutex<Option<Connection>>>,
}

impl RedisSession {
    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn db(&self) -> u8 {
        self.db
    }

    pub fn clone_handle(&self) -> Self {
        Self {
            id: self.id.clone(),
            host: self.host.clone(),
            port: self.port,
            db: self.db,
            conn: Arc::clone(&self.conn),
        }
    }

    pub fn with_connection<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| ConnectionError::io("redis connection lock poisoned"))?;
        let conn = guard
            .as_mut()
            .ok_or_else(|| ConnectionError::Disconnected {
                id: self.id.clone(),
            })?;
        f(conn)
    }

    pub fn ping(&self) -> ConnectionResult<String> {
        self.with_connection(|c| {
            redis::cmd("PING")
                .query::<String>(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    /// Target a database on the shared connection (#2270). RESP has no
    /// per-command db argument — SELECT is the only lever, and it runs
    /// inside the session lock so a concurrent IPC cannot slip its own
    /// SELECT between this one and the command (the #1569 race, one
    /// socket later). `None` targets the session's own db (#2456): the
    /// connection's CURRENT db is whatever the last SELECT set, so a
    /// bare no-op after `scan(Some(7), …)` would read db 7 — the session
    /// db must always be re-SELECTed.
    fn select_db(c: &mut Connection, own_db: u8, db: Option<u16>) -> ConnectionResult<()> {
        let db = db.unwrap_or(u16::from(own_db));
        let _: () = redis::cmd("SELECT")
            .arg(db)
            .query(c)
            .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
        Ok(())
    }

    /// Flutter `Databases (N)` parity (#2270): the server's database
    /// indices — `CONFIG GET databases`, falling back to 16 when the
    /// command is denied (RedisDatabasesView.getMaxDatabases' fallback) —
    /// with the per-db key/expiry counts from `INFO`'s keyspace section.
    /// A db absent from INFO carries zero: an empty db is a valid row.
    pub fn keyspace(&self) -> ConnectionResult<Vec<RedisDbKeyspace>> {
        self.with_connection(|c| {
            // A denied CONFIG (renamed or disabled on managed servers)
            // lands on the Flutter parity fallback, not an error row —
            // the INFO round-trip below is the one that must answer
            // (#2270 review).
            let config: Vec<(String, String)> = redis::cmd("CONFIG")
                .arg("GET")
                .arg("databases")
                .query(c)
                .unwrap_or_default();
            let count = databases_from_config(&config);
            let info: String = redis::cmd("INFO")
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            let counts = parse_keyspace_info(&info);
            Ok((0..count)
                .map(|db| {
                    let (keys, expires) = counts.get(&db).copied().unwrap_or((0, 0));
                    RedisDbKeyspace { db, keys, expires }
                })
                .collect())
        })
    }

    /// SCAN subset — returns next cursor + key page (Flutter `scan` parity).
    pub fn scan(
        &self,
        db: Option<u16>,
        cursor: u64,
        pattern: Option<&str>,
        count: Option<usize>,
    ) -> ConnectionResult<RedisScanPage> {
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            let mut cmd = redis::cmd("SCAN");
            cmd.arg(cursor);
            if let Some(pat) = pattern {
                if !pat.is_empty() {
                    cmd.arg("MATCH").arg(pat);
                }
            }
            if let Some(n) = count {
                if n > 0 {
                    cmd.arg("COUNT").arg(n);
                }
            }
            let (next_cursor, keys): (u64, Vec<String>) = cmd
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(RedisScanPage { next_cursor, keys })
        })
    }

    pub fn get(&self, db: Option<u16>, key: &str) -> ConnectionResult<Option<String>> {
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            c.get(key)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    pub fn set(&self, db: Option<u16>, key: &str, value: &str) -> ConnectionResult<()> {
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            c.set::<_, _, ()>(key, value)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    /// #2088 delete key(s): one DEL for the whole set — the browser's
    /// delete button, the key-row ✕ and the tree folder's multi-delete
    /// all ride it, and the reply counts how many keys existed. Flutter's
    /// `del` (single) and `delMany` (folder) merge into this one path;
    /// shortcut: UNLINK's background-free (Flutter delMany) is skipped —
    /// DEL is correct on every server version and one round-trip either way.
    pub fn del(&self, db: Option<u16>, keys: &[String]) -> ConnectionResult<i64> {
        if keys.is_empty() {
            return Ok(0);
        }
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            let mut cmd = redis::cmd("DEL");
            for key in keys {
                cmd.arg(key.as_str());
            }
            cmd.query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    /// #2088 TTL edit (Flutter `_setTtl` parity): a positive seconds value
    /// runs EXPIRE, zero (or less) clears the expiry with PERSIST. The
    /// post-write TTL rides back in the reply (the `Ttl` enum keeps the
    /// -1/-2 magic numbers out of the client), so the browser patches its
    /// label without a second round-trip.
    pub fn set_ttl(&self, db: Option<u16>, key: &str, seconds: i64) -> ConnectionResult<Ttl> {
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            let mut cmd = redis::cmd(if seconds > 0 { "EXPIRE" } else { "PERSIST" });
            cmd.arg(key);
            if seconds > 0 {
                cmd.arg(seconds);
            }
            let _: () = cmd
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            let raw: i64 = redis::cmd("TTL")
                .arg(key)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(Ttl::from_redis(raw))
        })
    }

    pub fn key_type(&self, db: Option<u16>, key: &str) -> ConnectionResult<String> {
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            redis::cmd("TYPE")
                .arg(key)
                .query::<String>(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    pub fn ttl(&self, db: Option<u16>, key: &str) -> ConnectionResult<i64> {
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            redis::cmd("TTL")
                .arg(key)
                .query::<i64>(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    /// Flutter `typesAndTtls` subset — TYPE (+ TTL) for a key page.
    /// One pipeline for the whole page: TYPE+TTL were separate round-trips
    /// per key — an 80-key page cost 160 RTTs (#2049). The pipeline is a
    /// single write + single read regardless of key count.
    pub fn types_and_ttls(
        &self,
        db: Option<u16>,
        keys: &[String],
    ) -> ConnectionResult<Vec<RedisKeyMeta>> {
        if keys.is_empty() {
            return Ok(vec![]);
        }
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            let mut pipe = redis::pipe();
            for key in keys {
                pipe.cmd("TYPE").arg(key);
                pipe.cmd("TTL").arg(key);
            }
            let raw: Vec<(String, i64)> = pipe
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(keys
                .iter()
                .zip(raw)
                .map(|(key, (key_type, ttl))| RedisKeyMeta {
                    key: key.clone(),
                    key_type,
                    ttl: Ttl::from_redis(ttl),
                })
                .collect())
        })
    }

    /// Load key contents (#2278): the browser knows the key's type from
    /// its meta page, so the click path packs TTL + the matching content
    /// command into ONE round-trip. Without a known type (or on a stale
    /// known type — WRONGTYPE aborts the packed read) the host resolves
    /// TYPE + TTL in one round-trip and fetches the content second.
    /// HSCAN/SSCAN replace the unbounded HGETALL/SMEMBERS: one capped
    /// batch plus a `truncated` flag; LRANGE/ZRANGE keep the 0..199 cap
    /// and flag truncation at the bound.
    pub fn read_key(
        &self,
        db: Option<u16>,
        key: &str,
        known_type: Option<&str>,
    ) -> ConnectionResult<RedisKeyView> {
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            if let Some(t) = known_type.filter(|t| CONTENT_TYPES.contains(t)) {
                let packed = {
                    let mut pipe = redis::pipe();
                    pipe.cmd("TTL").arg(key);
                    pipe.add_command(content_command(t, key));
                    pipe.query::<(i64, Value)>(c)
                };
                if let Ok((ttl, content)) = packed {
                    let ttl = Ttl::from_redis(ttl);
                    // A key deleted between the meta page and the click:
                    // both paths must render the "expired" state, not an
                    // empty value of the stale type.
                    if matches!(ttl, Ttl::Absent) {
                        return Ok(RedisKeyView::None {
                            key: key.to_owned(),
                            ttl,
                        });
                    }
                    return Ok(build_view(key, t, ttl, content));
                }
            }
            let mut pipe = redis::pipe();
            pipe.cmd("TYPE").arg(key);
            pipe.cmd("TTL").arg(key);
            let (key_type, ttl): (String, i64) = pipe
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            let ttl = Ttl::from_redis(ttl);
            if key_type == "none" || matches!(ttl, Ttl::Absent) {
                return Ok(RedisKeyView::None {
                    key: key.to_owned(),
                    ttl,
                });
            }
            if !CONTENT_TYPES.contains(&key_type.as_str()) {
                return Ok(RedisKeyView::Unsupported {
                    key: key.to_owned(),
                    ttl,
                    raw: key_type,
                });
            }
            let content = fetch_content(c, key, &key_type)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(build_view(key, &key_type, ttl, content))
        })
    }

    /// #2089 CLI console (Flutter `RedisCliWorkspace.sendCommand` parity):
    /// run an arbitrary command — the client parses and quotes the line,
    /// the host only forwards the args — and format the reply the way
    /// redis-cli renders it. A server error lands as an `(error)` output
    /// entry (`is_error`), not an IPC failure: a WRONGTYPE is terminal
    /// console output, not a broken pane.
    pub fn exec(&self, db: Option<u16>, args: &[String]) -> ConnectionResult<RedisExecOutput> {
        let Some((name, rest)) = args.split_first() else {
            return Err(ConnectionError::invalid_config("redis exec: empty command"));
        };
        self.with_connection(|c| {
            Self::select_db(c, self.db, db)?;
            let mut cmd = redis::cmd(name);
            for arg in rest {
                cmd.arg(arg.as_str());
            }
            let started = std::time::Instant::now();
            let (output, is_error) = match cmd.query::<Value>(c) {
                Ok(value) => (format_reply(&value), false),
                Err(e) => (format!("(error) {e}"), true),
            };
            Ok(RedisExecOutput {
                output,
                is_error,
                latency_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            })
        })
    }
}

/// One CLI execution's rendered output (#2089) — `is_error` colors the
/// entry destructively, `latency_ms` is the command's round-trip time.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisExecOutput {
    pub output: String,
    pub is_error: bool,
    pub latency_ms: u64,
}

/// Flutter `formatRespReply` parity (redis_cli_workspace.dart:174-217):
/// a reply renders the way redis-cli prints it — `(integer)`, quoted
/// bulk, numbered nested arrays.
fn format_reply(v: &Value) -> String {
    match v {
        Value::Nil => "(nil)".to_owned(),
        Value::Int(n) => format!("(integer) {n}"),
        Value::Boolean(b) => format!("(integer) {}", if *b { 1 } else { 0 }),
        Value::BulkString(b) => bulk_label(b),
        Value::SimpleString(s) => s.clone(),
        Value::Okay => "OK".to_owned(),
        Value::Double(d) => d.to_string(),
        Value::BigNumber(n) => n.to_string(),
        Value::VerbatimString { text, .. } => text.clone(),
        // The client gives the data instead of the whole attribute reply.
        Value::Attribute { data, .. } => format_reply(data),
        Value::ServerError(e) => match e.details() {
            Some(detail) => format!("(error) {}: {}", e.code(), detail),
            None => format!("(error) {}", e.code()),
        },
        Value::Array(items) | Value::Set(items) | Value::Push { data: items, .. } => {
            format_array(items)
        }
        Value::Map(pairs) => {
            // Flutter renders any List as a numbered array; a map's pairs
            // become `key => value` entries in the same shape.
            let rendered: Vec<Value> = pairs
                .iter()
                .map(|(k, val)| Value::Array(vec![k.clone(), val.clone()]))
                .collect();
            format_array(&rendered)
        }
        // `Value` is #[non_exhaustive] since redis 1.0 — a reply type the
        // crate adds later renders through Debug until we pin its shape.
        other => format!("{other:?}"),
    }
}

/// Cap on the CLI reply's rendered array width (#2089 review): an
/// unbounded `LRANGE 0 -1` on a huge list used to build a megabyte
/// string and ship it over IPC whole — the reply keeps the first cap
/// items plus a truncated tail (the read_key page-cap discipline).
const REDIS_CLI_REPLY_CAP: usize = 256;

fn format_array(items: &[Value]) -> String {
    if items.is_empty() {
        return "(empty array)".to_owned();
    }
    let mut buf = String::new();
    write_array_items(items, "", &mut buf);
    buf.trim_end().to_owned()
}

fn write_array_items(items: &[Value], indent: &str, buf: &mut String) {
    // The cap threads through the recursion (#2089 review r2): every
    // nesting level bounds its own width and prints its own truncated
    // tail — a nested-array bomb is cut at each level, not only at the
    // root, and the root's slice lives here instead of the caller.
    let rendered = items.len().min(REDIS_CLI_REPLY_CAP);
    for (i, item) in items.iter().enumerate().take(rendered) {
        let num_prefix = format!("{indent}{}) ", i + 1);
        // Nested arrays print their own header line, then indent deeper
        // (Flutter _formatRespArray's writeln(numPrefix) + '   ' indent).
        match item {
            // Flutter _formatRespArray: an empty nested array stays on
            // its own line; a non-empty one gets the header + indent.
            Value::Array(inner) if inner.is_empty() => {
                let _ = writeln!(buf, "{num_prefix}(empty array)");
            }
            Value::Array(inner) => {
                let _ = writeln!(buf, "{num_prefix}");
                write_array_items(inner, &format!("   {indent}"), buf);
            }
            other => {
                let _ = writeln!(buf, "{num_prefix}{}", format_reply(other));
            }
        }
    }
    if items.len() > rendered {
        let _ = writeln!(buf, "{indent}… {} more (truncated)", items.len() - rendered);
    }
}

/// Flutter `RedisBulkValue.label` for non-UTF-8 payloads (redis_bulk.dart:
/// 50-57): hex, capped with a size tail past 48 hex chars. The cap is
/// checked BEFORE the hex loop (#2089 review): a megabyte binary never
/// encodes more than the 24 bytes it renders.
fn bulk_label(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return format!("\"{s}\"");
    }
    if bytes.len() <= 24 {
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        return format!("0x{hex}");
    }
    let head: String = bytes.iter().take(24).map(|b| format!("{b:02x}")).collect();
    format!("0x{head}… ({} B)", bytes.len())
}

/// The content command for a key type — shared by the fast and resolved
/// paths so a WRONGTYPE fall-through re-sends the identical command.
fn content_command(key_type: &str, key: &str) -> redis::Cmd {
    let name = match key_type {
        "string" => "GET",
        "hash" => "HSCAN",
        "list" => "LRANGE",
        "set" => "SSCAN",
        _ => "ZRANGE",
    };
    let mut cmd = redis::cmd(name);
    cmd.arg(key);
    match key_type {
        "hash" | "set" => {
            cmd.arg(0).arg("COUNT").arg(REDIS_SCAN_BATCH);
        }
        "list" => {
            cmd.arg(0).arg(REDIS_PAGE_CAP - 1);
        }
        "zset" => {
            cmd.arg(0).arg(REDIS_PAGE_CAP - 1).arg("WITHSCORES");
        }
        _ => {}
    }
    cmd
}

fn fetch_content(c: &mut redis::Connection, key: &str, key_type: &str) -> RedisResult<Value> {
    content_command(key_type, key).query(c)
}

fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::BulkString(b) => String::from_utf8(b.clone()).ok(),
        Value::SimpleString(s) => Some(s.clone()),
        _ => None,
    }
}

/// Lossy decode for content values: binary-safe keys and fields must not
/// drop the whole reply (or the whole list) on one bad utf-8 sequence.
fn value_to_string_lossy(v: &Value) -> String {
    match v {
        Value::BulkString(b) => String::from_utf8_lossy(b).into_owned(),
        Value::SimpleString(s) => s.clone(),
        _ => String::new(),
    }
}

/// HSCAN/SSCAN reply: [cursor, flat field/value (or member) array].
fn scan_reply(v: &Value) -> Option<(String, Vec<String>)> {
    let items = match v {
        Value::Array(items) if items.len() == 2 => items,
        _ => return None,
    };
    let cursor = value_to_string(&items[0])?;
    let pairs = match &items[1] {
        Value::Array(pairs) => pairs,
        _ => return None,
    };
    let mut flat = Vec::with_capacity(pairs.len());
    for item in pairs {
        flat.push(value_to_string_lossy(item));
    }
    Some((cursor, flat))
}

fn build_view(key: &str, key_type: &str, ttl: Ttl, content: Value) -> RedisKeyView {
    match key_type {
        "string" => RedisKeyView::String {
            key: key.to_owned(),
            ttl,
            value: match &content {
                Value::Nil => None,
                other => Some(value_to_string_lossy(other)),
            },
        },
        "hash" => {
            let (cursor, flat) = scan_reply(&content).unwrap_or_default();
            let max_values = REDIS_SCAN_BATCH * 2;
            let capped = flat.len() > max_values;
            let truncated = (!cursor.is_empty() && cursor != "0") || capped;
            let flat: Vec<String> = flat.into_iter().take(max_values).collect();
            let mut fields: Vec<RedisHashField> = flat
                .chunks(2)
                .map(|pair| RedisHashField {
                    field: pair[0].clone(),
                    value: pair.get(1).cloned().unwrap_or_default(),
                })
                .collect();
            fields.sort_by(|a, b| a.field.cmp(&b.field));
            RedisKeyView::Hash {
                key: key.to_owned(),
                ttl,
                fields,
                truncated,
            }
        }
        "list" => {
            // Truncation is derived from the pre-decode reply length: a
            // lossy-decoded entry must not shrink the cap check.
            let items: Vec<&Value> = match &content {
                Value::Array(items) => items.iter().collect(),
                _ => Vec::new(),
            };
            let truncated = items.len() == REDIS_PAGE_CAP;
            let values: Vec<String> = items.iter().map(|v| value_to_string_lossy(v)).collect();
            RedisKeyView::List {
                key: key.to_owned(),
                ttl,
                values,
                truncated,
            }
        }
        "set" => {
            let (cursor, members) = scan_reply(&content).unwrap_or_default();
            let capped = members.len() > REDIS_SCAN_BATCH;
            let truncated = (!cursor.is_empty() && cursor != "0") || capped;
            let mut members: Vec<String> = members.into_iter().take(REDIS_SCAN_BATCH).collect();
            members.sort();
            RedisKeyView::Set {
                key: key.to_owned(),
                ttl,
                members,
                truncated,
            }
        }
        _ => {
            // zset: flat member/score array.
            let items: Vec<Value> = match &content {
                Value::Array(items) => items.clone(),
                _ => Vec::new(),
            };
            let truncated = items.len() >= REDIS_PAGE_CAP * 2;
            let mut members: Vec<RedisZsetMember> = Vec::new();
            let mut pair = items.into_iter();
            while let (Some(m), Some(s)) = (pair.next(), pair.next()) {
                let score = match &s {
                    Value::BulkString(b) => {
                        String::from_utf8_lossy(b).parse::<f64>().unwrap_or(0.0)
                    }
                    Value::SimpleString(s) => s.parse::<f64>().unwrap_or(0.0),
                    _ => 0.0,
                };
                if members.len() == REDIS_PAGE_CAP {
                    break;
                }
                members.push(RedisZsetMember {
                    member: value_to_string_lossy(&m),
                    score,
                });
            }
            RedisKeyView::ZSet {
                key: key.to_owned(),
                ttl,
                members,
                truncated,
            }
        }
    }
}

impl ConnectionSession for RedisSession {
    fn id(&self) -> &ConnectionId {
        &self.id
    }

    fn driver(&self) -> DriverKind {
        DriverKind::Redis
    }

    fn disconnect(&self) -> ConnectionResult<()> {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| ConnectionError::io("redis connection lock poisoned"))?;
        *guard = None;
        Ok(())
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

#[derive(Debug, Clone)]
pub struct RedisConnectParams {
    pub host: String,
    pub port: u16,
    pub password: Option<String>,
    pub username: Option<String>,
    /// The connection's OWN db — the profile layer validates 0..255
    /// ("redis database index must be 0..255"); the per-command override
    /// is wider (u16, the `CONFIG databases` width — #2270 review).
    pub db: Option<u8>,
    pub id: Option<ConnectionId>,
    /// Canonical ssl mode from the profile (#2415); `None` → the driver
    /// default (plain `redis://`).
    pub ssl_mode: Option<super::ssl::SslMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanPage {
    pub next_cursor: u64,
    pub keys: Vec<String>,
}

/// A scan page WITH the typed metas for its keys — one IPC per page
/// instead of scan→metas (#2291 S11).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanPageWithMetas {
    pub next_cursor: u64,
    pub keys: Vec<String>,
    pub metas: Vec<RedisKeyMeta>,
}

/// One row of the server's database list (#2270 — Flutter's
/// `Databases (N)` tile): the db index and the per-db counts from
/// `INFO`'s keyspace section. A db absent from INFO carries zeros.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisDbKeyspace {
    pub db: u16,
    pub keys: i64,
    pub expires: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyMeta {
    pub key: String,
    pub key_type: String,
    pub ttl: Ttl,
}

/// TTL reply without the magic numbers leaking: Redis answers -1 for
/// "exists, no expiry" and -2 for "key absent" (#2115).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Ttl {
    NoExpiry,
    Absent,
    Seconds { seconds: i64 },
}

impl Ttl {
    pub fn from_redis(raw: i64) -> Self {
        match raw {
            -1 => Self::NoExpiry,
            -2 => Self::Absent,
            seconds => Self::Seconds { seconds },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisHashField {
    pub field: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisZsetMember {
    pub member: String,
    pub score: f64,
}

/// Typed key payload for the browser (Flutter `RedisKeyEditor` load) —
/// one variant per Redis type, so a hash view can never carry zset
/// members (#2115). `Unsupported` keeps future types (stream, …)
/// renderable with their raw name.
/// HSCAN/SSCAN batch cap (#2278): one capped round-trip replaces the
/// unbounded HGETALL/SMEMBERS. COUNT is a hint — the reply is also hard-
/// sliced client-side so the bound holds regardless of Redis iteration
/// behaviour; the scan cursor flags truncation.
const REDIS_SCAN_BATCH: usize = 500;
/// LRANGE/ZRANGE page cap (#2278): the pre-existing 0..=199 bound, named.
/// A full page flags truncation — the key may have more entries.
const REDIS_PAGE_CAP: usize = 200;
/// Types the content fast-path can serve without a TYPE round-trip.
const CONTENT_TYPES: [&str; 5] = ["string", "hash", "list", "set", "zset"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "keyType", rename_all = "lowercase")]
pub enum RedisKeyView {
    None {
        key: String,
        ttl: Ttl,
    },
    /// `value` stays `None` only if the key expired between TYPE and GET.
    String {
        key: String,
        ttl: Ttl,
        value: Option<String>,
    },
    Hash {
        key: String,
        ttl: Ttl,
        fields: Vec<RedisHashField>,
        /// The HSCAN batch stopped at a non-zero cursor (#2278).
        truncated: bool,
    },
    List {
        key: String,
        ttl: Ttl,
        values: Vec<String>,
        /// The page hit the LRANGE cap (#2278) — more entries may exist.
        truncated: bool,
    },
    Set {
        key: String,
        ttl: Ttl,
        members: Vec<String>,
        /// The SSCAN batch stopped at a non-zero cursor (#2278).
        truncated: bool,
    },
    ZSet {
        key: String,
        ttl: Ttl,
        members: Vec<RedisZsetMember>,
        /// The page hit the ZRANGE cap (#2278) — more entries may exist.
        truncated: bool,
    },
    Unsupported {
        key: String,
        ttl: Ttl,
        raw: String,
    },
}

/// The connect URL — scheme `rediss://` when the session raises TLS from
/// the canonical ssl mode (#2415), plain `redis://` otherwise; a pasted
/// full URL gets the same scheme upgrade.
fn connect_url(params: &RedisConnectParams) -> String {
    let host = params.host.trim();
    let tls = params
        .ssl_mode
        .map(super::ssl::session_tls)
        .unwrap_or(false);
    let scheme = if tls { "rediss" } else { "redis" };
    let db = params.db.unwrap_or(0);

    let mut url = if let Some(pw) = params.password.as_deref().filter(|s| !s.is_empty()) {
        let user = params
            .username
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        // {scheme}://user:password@host:port/db
        format!(
            "{scheme}://{}:{}@{}:{}/{}",
            urlencoding_user(user),
            urlencoding_user(pw),
            host,
            params.port,
            db
        )
    } else {
        format!("{scheme}://{}:{}/{}", host, params.port, db)
    };

    // Allow full redis:// URLs in host (advanced paste). Persisted URLs are
    // stripped of userinfo by the command layer (#2021) — re-insert the
    // resolved password so keyring/typed secrets still authenticate.
    if host.contains("://") {
        url = match params.password.as_deref().filter(|s| !s.is_empty()) {
            Some(pw) => with_password(host, params.username.as_deref(), pw),
            None => host.to_owned(),
        };
        if tls {
            if let Some(rest) = url.strip_prefix("redis://") {
                url = format!("rediss://{rest}");
            }
        }
    }
    url
}

/// Open a Redis TCP session and smoke with PING.
pub fn open_redis(params: RedisConnectParams) -> ConnectionResult<RedisSession> {
    let host = params.host.trim();
    if host.is_empty() {
        return Err(ConnectionError::invalid_config("redis host is empty"));
    }
    if params.port == 0 {
        return Err(ConnectionError::invalid_config("redis port is 0"));
    }
    let db = params.db.unwrap_or(0);

    // #2415: the session-layer TLS intent (canonical ssl mode →
    // `rediss://`) lands here — the driver itself only ever sees the URL.
    let url = connect_url(&params);

    let client = Client::open(url.as_str())
        .map_err(|e| ConnectionError::invalid_config(format!("invalid redis url: {e}")))?;

    let mut conn = client
        .get_connection()
        .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;

    let pong: String = redis::cmd("PING")
        .query(&mut conn)
        .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
    if !pong.eq_ignore_ascii_case("PONG") {
        return Err(ConnectionError::driver(
            DriverKind::Redis,
            format!("unexpected PING reply: {pong}"),
        ));
    }

    // #2456 (review): a pasted URL can carry its own `/N` path, so the
    // socket may open on a db the profile field never named — and
    // `select_db`'s None fallback now targets `self.db`, so the two sources
    // of truth must agree. `CURRENT` is the only reliable probe (the crate's
    // cached db is never updated by SELECT); parse as i64 — the wire type —
    // so a db >= 256 is clamped onto the profile's u8 field, never silently
    // reverted to it.
    let db = redis::cmd("CURRENT")
        .query::<i64>(&mut conn)
        .map(|n| n.clamp(0, u8::MAX as i64) as u8)
        .unwrap_or(db);

    let id = params
        .id
        .filter(|i| !i.as_str().trim().is_empty())
        .unwrap_or_default();

    Ok(RedisSession {
        id,
        host: strip_userinfo(host),
        port: params.port,
        db,
        conn: Arc::new(Mutex::new(Some(conn))),
    })
}

/// The db count used when `CONFIG GET databases` is denied or missing —
/// RedisDatabasesView.getMaxDatabases' fallback (Flutter parity, #2270).
const DEFAULT_REDIS_DATABASES: u16 = 16;

/// `CONFIG GET databases` reply ("databases" pair) → the count, with the
/// fallback for a denied or malformed reply.
fn databases_from_config(config: &[(String, String)]) -> u16 {
    config
        .iter()
        .find(|(name, _)| name == "databases")
        .and_then(|(_, value)| value.trim().parse().ok())
        .unwrap_or(DEFAULT_REDIS_DATABASES)
}

/// The `INFO` keyspace section — `db<N>:keys=<k>,expires=<e>,avg_ttl=<a>`
/// lines — as db → (keys, expires). Flutter's redis_info.dart parser,
/// the fields the sidebar badges need (#2270). No other INFO line starts
/// with `db<N>:`, so a whole-INFO scan is safe.
fn parse_keyspace_info(info: &str) -> std::collections::HashMap<u16, (i64, i64)> {
    let mut out = std::collections::HashMap::new();
    for line in info.lines() {
        let line = line.trim_end_matches('\r');
        let Some(rest) = line.strip_prefix("db") else {
            continue;
        };
        let Some((index, fields)) = rest.split_once(':') else {
            continue;
        };
        let Ok(db) = index.trim().parse::<u16>() else {
            continue;
        };
        let mut keys = 0;
        let mut expires = 0;
        for pair in fields.split(',') {
            let Some((name, value)) = pair.split_once('=') else {
                continue;
            };
            match name {
                "keys" => keys = value.parse().unwrap_or(0),
                "expires" => expires = value.parse().unwrap_or(0),
                _ => {}
            }
        }
        out.insert(db, (keys, expires));
    }
    out
}

fn urlencoding_user(s: &str) -> String {
    // Minimal encode for password special chars in redis URL.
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

#[cfg(test)]
mod tests {
    use super::*;

    fn skip_live() -> bool {
        if std::env::var_os("QUERYA_SKIP_REDIS").is_some() {
            eprintln!("skip redis live test (QUERYA_SKIP_REDIS)");
            return true;
        }
        false
    }

    fn live_params() -> RedisConnectParams {
        let url = std::env::var("QUERYA_REDIS_URL")
            .unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into());
        // Parse host/port/db loosely from URL for open_redis host-url path.
        RedisConnectParams {
            host: url,
            port: 6379,
            password: None,
            username: None,
            db: Some(15),
            id: None,
            ssl_mode: None,
        }
    }

    /// Fail-closed live session (#2373): a connect error must fail the test
    /// loudly — silent skips once hid the container-less CI run. The
    /// QUERYA_SKIP_REDIS escape hatch for local runs without Docker is
    /// checked by `skip_live()` before any test reaches this.
    fn live_session() -> RedisSession {
        match open_redis(live_params()) {
            Ok(s) => s,
            Err(e) => panic!("redis live test: connect failed: {e}"),
        }
    }

    #[test]
    fn open_rejects_empty_host() {
        let result = open_redis(RedisConnectParams {
            host: "  ".into(),
            port: 6379,
            password: None,
            username: None,
            db: None,
            id: None,
            ssl_mode: None,
        });
        assert!(matches!(result, Err(ConnectionError::InvalidConfig { .. })));
    }

    /// #2415: session-layer TLS — the canonical ssl mode raises the
    /// scheme to `rediss://` (built URL and pasted full URL alike);
    /// `disable`/absent keep plain `redis://`. Pure: no live server.
    #[test]
    fn connect_url_applies_the_tls_scheme() {
        use super::super::ssl::SslMode;
        let params = |ssl_mode: Option<SslMode>| RedisConnectParams {
            host: "127.0.0.1".into(),
            port: 6379,
            password: None,
            username: None,
            db: Some(15),
            id: None,
            ssl_mode,
        };
        assert!(
            connect_url(&params(Some(SslMode::Require))).starts_with("rediss://127.0.0.1:6379/15")
        );
        assert!(
            connect_url(&params(Some(SslMode::Disable))).starts_with("redis://127.0.0.1:6379/15")
        );
        assert!(connect_url(&params(None)).starts_with("redis://"));
        // The credentials ride the URL under the rediss scheme too.
        let mut with_pw = params(Some(SslMode::Require));
        with_pw.username = Some("u".into());
        with_pw.password = Some("p@ss".into());
        assert_eq!(connect_url(&with_pw), "rediss://u:p%40ss@127.0.0.1:6379/15");
        // A pasted full URL gets the scheme upgrade.
        let mut pasted = params(Some(SslMode::Require));
        pasted.host = "redis://db.example.com:6379/0".into();
        assert_eq!(connect_url(&pasted), "rediss://db.example.com:6379/0");
        // A pasted rediss:// stays rediss even when the mode says disable
        // — the explicit paste wins over the form default.
        let mut pasted_tls = params(Some(SslMode::Disable));
        pasted_tls.host = "rediss://db.example.com:6379/0".into();
        assert_eq!(connect_url(&pasted_tls), "rediss://db.example.com:6379/0");
    }

    #[test]
    fn keyspace_info_parse_covers_the_badge_fields() {
        // The INFO keyspace section verbatim (#2270): the fields the
        // sidebar badges need; other sections' lines carry no db<N>: form.
        let info = "# Server\nredis_version:7.2.0\r\n# Keyspace\r\ndb0:keys=17,expires=2,avg_ttl=100\r\ndb3:keys=0,expires=0,avg_ttl=0\r\n";
        let counts = parse_keyspace_info(info);
        assert_eq!(counts.get(&0), Some(&(17, 2)));
        assert_eq!(counts.get(&3), Some(&(0, 0)));
        assert_eq!(counts.get(&7), None);
    }

    #[test]
    fn databases_config_falls_back_when_denied() {
        let config = vec![("databases".to_owned(), "5".to_owned())];
        assert_eq!(databases_from_config(&config), 5);
        // A denied CONFIG (empty reply) and a malformed value both land on
        // the Flutter parity fallback — an error row would strand the tree.
        assert_eq!(databases_from_config(&[]), DEFAULT_REDIS_DATABASES);
        let junk = vec![("databases".to_owned(), "many".to_owned())];
        assert_eq!(databases_from_config(&junk), DEFAULT_REDIS_DATABASES);
    }

    /// #2089: the CLI console's reply rendering — redis-cli shape parity
    /// with Flutter `formatRespReply`. Pure: no live server.
    #[test]
    fn format_reply_renders_the_cli_shapes() {
        assert_eq!(format_reply(&Value::Nil), "(nil)");
        assert_eq!(format_reply(&Value::Int(42)), "(integer) 42");
        assert_eq!(format_reply(&Value::Int(-2)), "(integer) -2");
        assert_eq!(format_reply(&Value::Okay), "OK");
        assert_eq!(format_reply(&Value::SimpleString("PONG".into())), "PONG");
        // Bulk strings quote; non-UTF-8 falls back to the hex label.
        assert_eq!(
            format_reply(&Value::BulkString(b"hello".to_vec())),
            "\"hello\""
        );
        assert_eq!(format_reply(&Value::BulkString(vec![])), "\"\"");
        // 0xff is never valid UTF-8 — the hex-label branch.
        assert_eq!(format_reply(&Value::BulkString(vec![0xff, 0xfe])), "0xfffe");
        assert_eq!(format_reply(&Value::Array(vec![])), "(empty array)");
        assert_eq!(
            format_reply(&Value::Array(vec![
                Value::Int(1),
                Value::BulkString(b"two".to_vec()),
            ])),
            "1) (integer) 1\n2) \"two\""
        );
        // Nested arrays: the header line, then a deeper indent.
        let nested = Value::Array(vec![Value::Array(vec![
            Value::BulkString(b"a".to_vec()),
            Value::Array(vec![]),
        ])]);
        assert_eq!(
            format_reply(&nested),
            "1) \n   1) \"a\"\n   2) (empty array)"
        );
        // The rendered array width is capped (review): a 300-item list
        // keeps the first REDIS_CLI_REPLY_CAP items plus a truncated
        // tail instead of building the whole reply.
        let big: Vec<Value> = (0..300i64).map(Value::Int).collect();
        let rendered = format_reply(&Value::Array(big));
        assert!(
            rendered.contains("256) (integer) 255"),
            "{}",
            &rendered[..60]
        );
        assert!(rendered.ends_with("… 44 more (truncated)"));
        // Review r2: the cap threads through the recursion — a nested
        // array bomb is cut at its own level with its own indented tail.
        let nested_big = Value::Array(vec![Value::Array((0..300i64).map(Value::Int).collect())]);
        let nested_rendered = format_reply(&nested_big);
        assert!(nested_rendered.starts_with("1) \n   1) (integer) 0"));
        assert!(nested_rendered.contains("   256) (integer) 255"));
        assert!(nested_rendered.ends_with("   … 44 more (truncated)"));
    }

    /// #2089: the hex label's size tail past the 48-char cap — Flutter
    /// `RedisBulkValue.label` parity.
    #[test]
    fn bulk_label_caps_long_hex() {
        let bytes: Vec<u8> = std::iter::repeat_n(0xffu8, 40).collect();
        assert_eq!(bulk_label(&bytes), format!("0x{}… (40 B)", "ff".repeat(24)));
        let short: Vec<u8> = std::iter::repeat_n(0xf0u8, 20).collect();
        assert_eq!(bulk_label(&short), format!("0x{}", "f0".repeat(20)));
    }

    /// #2270: the keyspace rows and the db-targeted scan — the sidebar's
    /// db list and the browser's db pick, against a real server.
    #[test]
    fn live_keyspace_and_db_targeting() {
        if skip_live() {
            return;
        }
        let session = live_session();
        let rows = session.keyspace().unwrap();
        assert!(rows.len() >= 2, "keyspace rows: {rows:?}");
        assert_eq!(rows[0].db, 0);

        // A uniquely-named key in db 7: the dev-stack seed lives in db 0,
        // so db 0's scan must NOT see it and db 7's must.
        let key = format!("querya:2270:{}", uuid::Uuid::new_v4());
        session.set(Some(7), &key, "scoped").unwrap();

        let mut seen_in_7 = false;
        let mut cursor = 0u64;
        for _ in 0..32 {
            let page = session
                .scan(Some(7), cursor, Some("querya:2270:*"), Some(100))
                .unwrap();
            if page.keys.iter().any(|k| k == &key) {
                seen_in_7 = true;
                break;
            }
            if page.next_cursor == 0 {
                break;
            }
            cursor = page.next_cursor;
        }
        assert!(seen_in_7, "SCAN db 7 did not return {key}");

        let mut seen_in_0 = false;
        let mut cursor = 0u64;
        for _ in 0..32 {
            let page = session
                .scan(Some(0), cursor, Some("querya:2270:*"), Some(100))
                .unwrap();
            if page.keys.iter().any(|k| k == &key) {
                seen_in_0 = true;
                break;
            }
            if page.next_cursor == 0 {
                break;
            }
            cursor = page.next_cursor;
        }
        assert!(!seen_in_0, "SCAN db 0 saw db 7's {key}");

        // The row for db 7 counts the key just written.
        let rows = session.keyspace().unwrap();
        let db7 = rows.iter().find(|r| r.db == 7).expect("db 7 row");
        assert!(db7.keys >= 1, "db 7 keys: {}", db7.keys);

        // The targeted read returns the scoped value.
        match session.read_key(Some(7), &key, Some("string")).unwrap() {
            RedisKeyView::String { value, .. } => {
                assert_eq!(value.as_deref(), Some("scoped"));
            }
            other => panic!("expected a string view, got {other:?}"),
        }

        let _ = session.with_connection(|c| {
            let _: () = redis::cmd("SELECT")
                .arg(7u8)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            let _: () = redis::cmd("DEL")
                .arg(&key)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(())
        });
    }

    #[test]
    fn live_ping_set_get_scan() {
        if skip_live() {
            return;
        }
        let session = live_session();
        assert_eq!(session.ping().unwrap().to_uppercase(), "PONG");

        let key = format!("querya:test:{}", uuid::Uuid::new_v4());
        // #2456: Some → None → Some ordering. A bare SELECT of db 7 first
        // would leave the connection's CURRENT db on 7; the following
        // None calls must land back on the session's own db (15), which
        // only the re-SELECT makes true — a None-first test masked it.
        session.set(Some(7), &key, "scoped").unwrap();
        session.set(None, &key, "hello").unwrap();
        assert_eq!(session.get(None, &key).unwrap().as_deref(), Some("hello"));
        assert_eq!(
            session.get(Some(7), &key).unwrap().as_deref(),
            Some("scoped")
        );

        let mut cursor = 0u64;
        let mut found = false;
        for _ in 0..32 {
            let page = session
                .scan(None, cursor, Some("querya:test:*"), Some(50))
                .unwrap();
            if page.keys.iter().any(|k| k == &key) {
                found = true;
                break;
            }
            if page.next_cursor == 0 {
                break;
            }
            cursor = page.next_cursor;
        }
        assert!(found, "SCAN did not return {key}");

        // Cleanup — the key lives in both db 15 and db 7 (#2456 ordering).
        let _ = session.with_connection(|c| {
            let _: () = redis::cmd("SELECT")
                .arg(7u8)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            let _: () = redis::cmd("DEL")
                .arg(&key)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            let _: () = redis::cmd("SELECT")
                .arg(15u8)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            let _: () = redis::cmd("DEL")
                .arg(&key)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(())
        });

        let hash_key = format!("querya:test:hash:{}", uuid::Uuid::new_v4());
        session
            .with_connection(|c| {
                let _: () = redis::cmd("HSET")
                    .arg(&hash_key)
                    .arg("name")
                    .arg("Ada")
                    .arg("role")
                    .arg("admin")
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(())
            })
            .unwrap();
        let view = session.read_key(None, &hash_key, None).unwrap();
        match view {
            RedisKeyView::Hash { fields, .. } => {
                assert!(fields.iter().any(|f| f.field == "name" && f.value == "Ada"));
            }
            other => panic!("expected hash view, got {other:?}"),
        }
        let _ = session.with_connection(|c| {
            let _: () = redis::cmd("DEL")
                .arg(&hash_key)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(())
        });

        session.disconnect().unwrap();
    }

    /// #2049: the whole TYPE+TTL page goes through one pipeline — results
    /// must still line up with the requested key order.
    #[test]
    fn live_types_and_ttls_pipeline() {
        if skip_live() {
            return;
        }
        let session = live_session();
        let str_key = format!("querya:pt:{}", uuid::Uuid::new_v4());
        session.set(None, &str_key, "v").unwrap();
        session
            .with_connection(|c| {
                let _: () = redis::cmd("EXPIRE")
                    .arg(&str_key)
                    .arg(120)
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(())
            })
            .unwrap();
        let hash_key = format!("querya:pt:h:{}", uuid::Uuid::new_v4());
        session
            .with_connection(|c| {
                let _: () = redis::cmd("HSET")
                    .arg(&hash_key)
                    .arg("f")
                    .arg("v")
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(())
            })
            .unwrap();

        let metas = session
            .types_and_ttls(None, &[str_key.clone(), hash_key.clone()])
            .unwrap();
        assert_eq!(metas.len(), 2, "one meta per requested key");
        assert_eq!(metas[0].key, str_key, "results keep request order");
        assert_eq!(metas[0].key_type, "string");
        assert!(
            matches!(metas[0].ttl, Ttl::Seconds { seconds } if (1..=120).contains(&seconds)),
            "expected a bounded TTL, got {:?}",
            metas[0].ttl
        );
        assert_eq!(metas[1].key, hash_key);
        assert_eq!(metas[1].key_type, "hash");
        assert!(matches!(metas[1].ttl, Ttl::NoExpiry));

        // An empty page short-circuits without touching the connection.
        assert!(session.types_and_ttls(None, &[]).unwrap().is_empty());

        for k in [&str_key, &hash_key] {
            let _ = session.with_connection(|c| {
                let _: () = redis::cmd("DEL")
                    .arg(k)
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(())
            });
        }
        session.disconnect().unwrap();
    }
    /// #2278: the HSCAN cap holds — a 3000-field hash ships one capped
    /// batch with `truncated`, and the known-type fast path agrees with
    /// the resolved path; the string fast path round-trips a value.
    #[test]
    fn live_read_key_caps_and_truncates() {
        if skip_live() {
            return;
        }
        let session = live_session();
        let key = "querya:2278:hash";
        let setup: ConnectionResult<()> = session.with_connection(|c| {
            let _: () = redis::cmd("DEL")
                .arg(key)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            let mut hset = redis::cmd("HSET");
            hset.arg(key);
            for i in 0..3000 {
                hset.arg(format!("f{i:04}")).arg(format!("v{i:04}"));
            }
            let _: () = hset
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(())
        });
        setup.unwrap();

        let fast = session.read_key(None, key, Some("hash")).unwrap();
        let resolved = session.read_key(None, key, None).unwrap();
        match (&fast, &resolved) {
            (
                RedisKeyView::Hash {
                    fields, truncated, ..
                },
                RedisKeyView::Hash {
                    fields: other_fields,
                    truncated: other_truncated,
                    ..
                },
            ) => {
                assert_eq!(fields.len(), REDIS_SCAN_BATCH);
                assert!(
                    *truncated,
                    "3000-field hash must report a non-zero scan cursor"
                );
                assert_eq!(fields, other_fields);
                assert_eq!(truncated, other_truncated);
            }
            _ => panic!("expected hash views, got {fast:?} / {resolved:?}"),
        }

        session.set(None, "querya:2278:str", "hello").unwrap();
        let string_view = session
            .read_key(None, "querya:2278:str", Some("string"))
            .unwrap();
        match string_view {
            RedisKeyView::String { value, .. } => {
                assert_eq!(value.as_deref(), Some("hello"));
            }
            _ => panic!("expected a string view, got {string_view:?}"),
        }

        let _: ConnectionResult<()> = session.with_connection(|c| {
            let _: () = redis::cmd("DEL")
                .arg(key)
                .arg("querya:2278:str")
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(())
        });
    }

    /// #2089: the CLI console's exec path against a real server — the
    /// command round-trips, the reply renders, and a WRONGTYPE lands as
    /// an `(error)` entry instead of an IPC failure.
    #[test]
    fn live_exec_runs_commands_and_formats_replies() {
        if skip_live() {
            return;
        }
        let session = live_session();
        let key = format!("querya:2089:{}", uuid::Uuid::new_v4());

        let set = session
            .exec(None, &["SET".into(), key.clone(), "hello".into()])
            .unwrap();
        assert_eq!(set.output, "OK");
        assert!(!set.is_error);
        assert!(set.latency_ms < 5_000, "latency {} ms", set.latency_ms);

        let get = session.exec(None, &["GET".into(), key.clone()]).unwrap();
        assert_eq!(get.output, "\"hello\"");

        let ttl = session
            .exec(None, &["TTL".into(), format!("{key}:absent")])
            .unwrap();
        assert_eq!(ttl.output, "(integer) -2");

        // A WRONGTYPE renders as a terminal `(error)` entry, not Err.
        let wrong = session
            .exec(None, &["LPUSH".into(), key.clone(), "x".into()])
            .unwrap();
        assert!(wrong.is_error);
        assert!(wrong.output.starts_with("(error)"), "{}", wrong.output);

        let del = session.exec(None, &["DEL".into(), key.clone()]).unwrap();
        assert_eq!(del.output, "(integer) 1");

        // An empty command line never reaches the socket.
        assert!(matches!(
            session.exec(None, &[]),
            Err(ConnectionError::InvalidConfig { .. })
        ));
    }

    /// #2088: the delete count and the TTL edit's EXPIRE/PERSIST branch —
    /// the reply's `Ttl` is what the browser's label renders, so the
    /// magic numbers must land on their enum arms (-1 → NoExpiry,
    /// -2 → Absent) and a bounded TTL on Seconds.
    #[test]
    fn live_del_counts_and_set_ttl_edits() {
        if skip_live() {
            return;
        }
        let session = live_session();
        let prefix = format!("querya:2088:{}", uuid::Uuid::new_v4());
        let a = format!("{prefix}:a");
        let b = format!("{prefix}:b");
        let gone = format!("{prefix}:gone");
        session.set(None, &a, "1").unwrap();
        session.set(None, &b, "2").unwrap();

        // The delete counts every existing key of the one DEL; an empty
        // set short-circuits without touching the connection.
        assert_eq!(
            session
                .del(None, &[a.clone(), b.clone(), gone.clone()])
                .unwrap(),
            2
        );
        assert_eq!(session.del(None, &[]).unwrap(), 0);

        // EXPIRE branch — the bounded TTL is the label's input.
        session.set(None, &a, "1").unwrap();
        let ttl = session.set_ttl(None, &a, 120).unwrap();
        assert!(
            matches!(ttl, Ttl::Seconds { seconds } if (1..=120).contains(&seconds)),
            "expected a bounded TTL, got {ttl:?}"
        );

        // PERSIST branch — 0 clears the expiry (the label then reads
        // "No expiry", never -1's magic number).
        assert_eq!(session.set_ttl(None, &a, 0).unwrap(), Ttl::NoExpiry);

        // A TTL edit on a missing key still answers (-2 → Absent).
        assert_eq!(session.set_ttl(None, &gone, 30).unwrap(), Ttl::Absent);

        let _ = session.del(None, &[a, b]);
        session.disconnect().unwrap();
    }
}
