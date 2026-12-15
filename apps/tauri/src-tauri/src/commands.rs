use crate::connection::url_naming;
use crate::connection::url_sanitize::{
    inject_uri_password_if_missing, strip_userinfo, url_creds, with_password, without_password,
};
use crate::connection::{
    ConnectionConfig, ConnectionError, ConnectionId, ConnectionManager, ConnectionRegistry,
    ConnectionResult, DriverKind, ErdSchema, MongoCollectionStat, MongoFindResult, MongoIndexInfo,
    MongoMqlResult, MqlStatement, MySqlOverview, MysqlObjectDetail, PostgresObjectDetail,
    PostgresOverview, RedisDbKeyspace, RedisExecOutput, RedisKeyMeta, RedisKeyView, RedisScanPage,
    RedisScanPageWithMetas, RelationRowCount, SchemaObject, SchemaObjectKind, SqlObjectKind,
    SqlObjectNode, SqliteOverview, TableSchema, Ttl,
};
use crate::profiles::{
    ConnectionProfile, Folder, ProfileStore, ProfileStoreError, SqlHistoryEntry,
};
use crate::secrets::{bastion_account, bastion_jumps_account, SharedSecretStore};
use crate::staging::{
    apply_staging_request, preview_staging_request, ApplyResult, StagingApplyRequest,
    StagingPreview,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::State;

/// One jump hop of the persisted chain (#2102) — the same secret-slot
/// convention as the bastion: `key_path` present means key auth and
/// `secret` carries the passphrase, otherwise `secret` is the password.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshJumpPayload {
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub secret: Option<String>,
}

/// Bastion form for persistence (#2150): the non-secret half lands in the
/// profile columns; `secret` carries the password (password auth) or the
/// passphrase (key auth) into its keyring slot — one slot suffices because
/// the form allows exactly one secret.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshBastionForm {
    pub host: String,
    pub port: u16,
    pub username: String,
    /// `password` | `privateKey` | `agent` — the frontend authType vocabulary.
    pub auth_type: String,
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub secret: Option<String>,
    /// ProxyJump chain dialled before the bastion (#2102). The whole list
    /// (secrets included) rides the `{id}.bastion.jumps` keyring slot as
    /// JSON — an ordered list with per-hop secrets has no column shape.
    #[serde(default)]
    pub jump_hosts: Vec<SshJumpPayload>,
}

/// Persist the bastion form: non-secret half onto the profile, secret into
/// its keyring slot. Tri-state like `ssh_enabled` (#2029 review): `None`
/// keeps whatever the profile already persists.
fn persist_bastion(
    profile: &mut ConnectionProfile,
    form: Option<&SshBastionForm>,
    secrets: &SharedSecretStore,
) -> Result<(), ConnectionError> {
    let Some(form) = form else { return Ok(()) };
    profile.bastion_host = Some(form.host.trim().to_owned());
    profile.bastion_port = Some(i64::from(form.port));
    profile.bastion_username = Some(form.username.trim().to_owned());
    profile.bastion_auth = Some(form.auth_type.clone());
    profile.bastion_key_path = form
        .key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    // The secret slot tracks the form: switching password → privateKey (or
    // clearing the secret) must not leave a stale secret of the wrong kind
    // paired with the new auth_type (#2150 review).
    let slot = bastion_account(&profile.id);
    match form.secret.as_deref().filter(|s| !s.is_empty()) {
        Some(secret) => secrets
            .set_password(&slot, secret)
            .map_err(|e| ConnectionError::io(format!("keyring write (bastion): {e}")))?,
        None => {
            let _ = secrets.delete_password(&slot);
        }
    }
    // #2102: the jump chain (per-hop secrets included) rides its own slot
    // as JSON — an empty list clears it, like the secret slot above.
    let jumps_slot = bastion_jumps_account(&profile.id);
    if form.jump_hosts.is_empty() {
        let _ = secrets.delete_password(&jumps_slot);
    } else {
        let json = serde_json::to_string(&form.jump_hosts)
            .map_err(|e| ConnectionError::io(format!("jump hosts encode: {e}")))?;
        secrets
            .set_password(&jumps_slot, &json)
            .map_err(|e| ConnectionError::io(format!("keyring write (jumps): {e}")))?;
    }
    Ok(())
}

/// #2101 follow-up: apply the from-URL URI tri-state to the profile —
/// absent keeps the persisted URI (a reconnect must not wipe it), an
/// explicit blank clears it (host-mode edit — Flutter "do not resurrect a
/// previous URI"), a value replaces it with `effective_password` injected
/// into the userinfo when the URI carries a user but no password
/// (`injectUriPasswordIfMissing` parity). The keep branch refreshes the
/// URI's userinfo password to the effective one, so a keyring change
/// (re-auth) does not leave the stale secret in the column — the same
/// "the effective password wins" the Flutter edit merge produces.
fn apply_connection_string(
    profile: &mut ConnectionProfile,
    raw: Option<String>,
    effective_password: Option<&str>,
    // #2412: the keyring clear fired — a cleared secret must not
    // survive in the persisted URI's userinfo.
    clear: bool,
) {
    let password = effective_password.filter(|p| !p.trim().is_empty());
    match raw {
        None => {
            let Some(uri) = profile.connection_string.as_deref() else {
                return;
            };
            let Some(pw) = password else {
                if clear {
                    profile.connection_string = Some(without_password(uri));
                }
                return;
            };
            // Any userinfo refreshes — user-bearing (`bob@`, `bob:old@`)
            // or Redis-style password-only (`:old@`); a userinfo-free URI
            // has nothing to anchor on and stays as typed. When both
            // stores carry a password the EFFECTIVE (keyring) one wins
            // here — the value branch treats an explicitly typed URI's own
            // password as authoritative on that write (#2418 security
            // review round 2).
            let Some((user, _)) = url_creds(uri) else {
                return;
            };
            profile.connection_string =
                Some(with_password(&strip_userinfo(uri), user.as_deref(), pw));
        }
        Some(raw) => {
            let trimmed = raw.trim();
            profile.connection_string = if trimmed.is_empty() {
                None
            } else {
                Some(inject_uri_password_if_missing(trimmed, password))
            };
        }
    }
}

/// #2412: the keyring merge with clear semantics — a typed password
/// replaces the saved secret, an explicit clear deletes it (the
/// edit-save must not resurrect a secret the user removed), and a
/// blank without the clear keeps the saved one (#2103).
fn merge_password(
    secrets: &SharedSecretStore,
    profile_id: &str,
    password: Option<String>,
    clear: bool,
) -> Result<Option<String>, ConnectionError> {
    match password {
        Some(p) => {
            secrets
                .set_password(profile_id, &p)
                .map_err(|e| ConnectionError::io(format!("keyring write: {e}")))?;
            Ok(Some(p))
        }
        None if clear => {
            secrets
                .delete_password(profile_id)
                .map_err(|e| ConnectionError::io(format!("keyring delete: {e}")))?;
            Ok(None)
        }
        None => secrets
            .get_password(profile_id)
            .map_err(|e| ConnectionError::io(format!("keyring read: {e}"))),
    }
}

/// Bundled IPC args for Postgres/MySQL save+connect (keeps clippy under the limit).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectPostgresRequest {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub user: String,
    pub password: Option<String>,
    /// #2412: the edit form's explicit clear — a blank password plus
    /// this flag deletes the saved secret instead of keeping it
    /// (Flutter `removeSavedPassword`; a typed password still wins).
    #[serde(default)]
    pub clear_password: bool,
    pub folder_id: Option<String>,
    pub id: Option<String>,
    /// Ephemeral local-forward target when the connection runs through an SSH
    /// bastion (#2029); the profile keeps host/port as the real remote target.
    pub tunnel_host: Option<String>,
    pub tunnel_port: Option<u16>,
    /// Tri-state (#2029 review): `None` keeps the persisted flag, so a
    /// reconnect without the cached SSH form cannot wipe it.
    #[serde(default)]
    pub ssh_enabled: Option<bool>,
    /// Bastion form for persistence (#2150); `None` keeps the persisted form.
    #[serde(default)]
    pub ssh_bastion: Option<SshBastionForm>,
    /// Canonical TLS mode (#2020): `prefer` | `require` | `verify-ca` |
    /// `verify-full` | `disable`. Tri-state like `ssh_enabled` — `None`
    /// keeps the persisted value.
    #[serde(default)]
    pub ssl_mode: Option<String>,
    /// The raw URI of the from-URL intake (#2101 follow-up to #2406):
    /// persisted verbatim so its query parameters (`replicaSet`,
    /// `readPreference`, …) survive re-editing — Flutter `connectionString`
    /// parity. Tri-state like `ssl_mode`: `None` keeps the persisted URI.
    #[serde(default)]
    pub connection_string: Option<String>,
}

/// Same shape as Postgres — separate type so Tauri command names stay clear.
pub type ConnectMysqlRequest = ConnectPostgresRequest;

/// Redis save+connect args (`database` is the logical DB index as a string).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRedisRequest {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub database: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    /// #2412: the edit form's explicit clear — see ConnectPostgresRequest.
    #[serde(default)]
    pub clear_password: bool,
    /// Canonical TLS mode (#2020), tri-state: `None` keeps the persisted
    /// value. #2101: the from-URL intake (`rediss://`, `?ssl=true`) threads
    /// it through — the redis/mongo sessions do not consume it yet (their
    /// TLS is a follow-up), the profile round-trip carries it.
    #[serde(default)]
    pub ssl_mode: Option<String>,
    /// The from-URL intake's raw URI (#2101 follow-up to #2406); tri-state
    /// like `ssl_mode` — absent keeps the persisted URI, an explicit blank
    /// clears it (host-mode edit), a value replaces it.
    #[serde(default)]
    pub connection_string: Option<String>,
    pub folder_id: Option<String>,
    pub id: Option<String>,
    /// Ephemeral local-forward target when the connection runs through an SSH
    /// bastion (#2029); the profile keeps host/port as the real remote target.
    pub tunnel_host: Option<String>,
    pub tunnel_port: Option<u16>,
    /// Tri-state (#2029 review): `None` keeps the persisted flag, so a
    /// reconnect without the cached SSH form cannot wipe it.
    #[serde(default)]
    pub ssh_enabled: Option<bool>,
    /// Bastion form for persistence (#2150); `None` keeps the persisted form.
    #[serde(default)]
    pub ssh_bastion: Option<SshBastionForm>,
}

/// Mongo save+connect args.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectMongoRequest {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: Option<String>,
    pub password: Option<String>,
    /// #2412: the edit form's explicit clear — see ConnectPostgresRequest.
    #[serde(default)]
    pub clear_password: bool,
    pub auth_source: Option<String>,
    /// Canonical TLS mode (#2020), tri-state like ConnectRedisRequest's.
    #[serde(default)]
    pub ssl_mode: Option<String>,
    /// The from-URL intake's raw URI (#2101 follow-up to #2406); the mongo
    /// `replicaSet`/`readPreference` query parameters are exactly what the
    /// decomposed fields cannot carry, so the URI rides the profile.
    /// Tri-state — absent keeps the persisted URI, a blank clears it.
    #[serde(default)]
    pub connection_string: Option<String>,
    pub folder_id: Option<String>,
    pub id: Option<String>,
    /// Ephemeral local-forward target when the connection runs through an SSH
    /// bastion (#2029); the profile keeps host/port as the real remote target.
    pub tunnel_host: Option<String>,
    pub tunnel_port: Option<u16>,
    /// Tri-state (#2029 review): `None` keeps the persisted flag, so a
    /// reconnect without the cached SSH form cannot wipe it.
    #[serde(default)]
    pub ssh_enabled: Option<bool>,
    /// Bastion form for persistence (#2150); `None` keeps the persisted form.
    #[serde(default)]
    pub ssh_bastion: Option<SshBastionForm>,
}

#[tauri::command]
pub fn db_connect_sqlite(
    path: String,
    id: Option<String>,
    read_only: Option<bool>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionId, ConnectionError> {
    registry.connect(ConnectionConfig::Sqlite {
        path,
        id,
        read_only: read_only.unwrap_or(false),
    })
}

#[tauri::command]
pub fn db_connect_postgres(
    host: String,
    port: u16,
    database: String,
    user: String,
    password: Option<String>,
    id: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionId, ConnectionError> {
    registry.connect(ConnectionConfig::Postgres {
        host,
        port,
        database,
        user,
        password,
        id,
        ssl_mode: None,
    })
}

#[tauri::command]
pub fn db_connect_mysql(
    host: String,
    port: u16,
    database: String,
    user: String,
    password: Option<String>,
    id: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionId, ConnectionError> {
    registry.connect(ConnectionConfig::Mysql {
        host,
        port,
        database,
        user,
        password,
        id,
        ssl_mode: None,
    })
}

#[tauri::command]
pub fn db_connect_redis(
    host: String,
    port: u16,
    password: Option<String>,
    username: Option<String>,
    // The connection's own db — the profile layer validates 0..255; the
    // per-command override is the wider u16 (#2270 review).
    db: Option<u8>,
    id: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionId, ConnectionError> {
    registry.connect(ConnectionConfig::Redis {
        host,
        port,
        password,
        username,
        db,
        id,
        ssl_mode: None,
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn db_connect_mongo(
    host: String,
    port: u16,
    database: String,
    username: Option<String>,
    password: Option<String>,
    auth_source: Option<String>,
    id: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionId, ConnectionError> {
    registry.connect(ConnectionConfig::Mongo {
        host,
        port,
        database,
        username,
        password,
        auth_source,
        id,
        ssl_mode: None,
    })
}

#[tauri::command]
pub async fn mongo_ping(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<String, ConnectionError> {
    registry.with_mongo(&id, |s| s.ping())
}

#[tauri::command]
pub async fn mongo_list_databases(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<String>, ConnectionError> {
    registry.with_mongo(&id, |s| s.list_databases())
}

#[tauri::command]
pub async fn mongo_list_collections(
    id: ConnectionId,
    database: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<String>, ConnectionError> {
    registry.with_mongo(&id, |s| s.list_collections(&database))
}

#[tauri::command]
pub async fn mongo_find(
    id: ConnectionId,
    database: String,
    collection: String,
    filter_json: Option<String>,
    limit: Option<i64>,
    skip: Option<i64>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<MongoFindResult, ConnectionError> {
    registry.with_mongo(&id, |s| {
        // The explorer pages in natural order — no sort input (the MCP
        // `find_documents` tool is the sorted path, #2097).
        s.find(
            &database,
            &collection,
            filter_json.as_deref(),
            None,
            limit,
            skip,
        )
    })
}

/// #2090: the collection's match count — the explorer's pagination total
/// (the same session method the MCP `count_documents` tool uses, #2097).
#[tauri::command]
pub async fn mongo_count_documents(
    id: ConnectionId,
    database: String,
    collection: String,
    filter_json: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<i64, ConnectionError> {
    registry.with_mongo(&id, |s| {
        s.count(&database, &collection, filter_json.as_deref())
    })
}

/// #2090: insert an Extended-JSON document — returns the new `_id`.
#[tauri::command]
pub async fn mongo_insert_document(
    id: ConnectionId,
    database: String,
    collection: String,
    document_json: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<String, ConnectionError> {
    registry.with_mongo(&id, |s| {
        s.insert_document(&database, &collection, &document_json)
    })
}

/// #2090: replace the document matching `filter_json` — the editor's save.
#[tauri::command]
pub async fn mongo_replace_document(
    id: ConnectionId,
    database: String,
    collection: String,
    filter_json: Option<String>,
    document_json: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<u64, ConnectionError> {
    registry.with_mongo(&id, |s| {
        s.replace_document(
            &database,
            &collection,
            filter_json.as_deref(),
            &document_json,
        )
    })
}

/// #2090: delete the document matching `filter_json`.
#[tauri::command]
pub async fn mongo_delete_document(
    id: ConnectionId,
    database: String,
    collection: String,
    filter_json: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<u64, ConnectionError> {
    registry.with_mongo(&id, |s| {
        s.delete_document(&database, &collection, filter_json.as_deref())
    })
}

/// #2091: the MQL console's executor — one parsed statement (the webview's
/// `mqlParser.ts` output, `mongo_query_executor.dart` parity) against
/// `database`; `default_collection` is the explorer's selection the
/// statement falls back to.
#[tauri::command]
pub async fn mongo_mql_execute(
    id: ConnectionId,
    database: String,
    default_collection: Option<String>,
    statement_json: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<MongoMqlResult, ConnectionError> {
    let statement: MqlStatement = serde_json::from_str(&statement_json)
        .map_err(|e| ConnectionError::invalid_config(format!("invalid MQL statement: {e}")))?;
    registry.with_mongo(&id, |s| {
        s.execute_mql(&database, default_collection.as_deref(), &statement)
    })
}

/// #2092: the selected collection's indexes — the index manager's list.
#[tauri::command]
pub async fn mongo_list_indexes(
    id: ConnectionId,
    database: String,
    collection: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<MongoIndexInfo>, ConnectionError> {
    registry.with_mongo(&id, |s| s.list_indexes(&database, &collection))
}

/// #2092: create an index — the create dialog's submit; returns the name.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mongo_create_index(
    id: ConnectionId,
    database: String,
    collection: String,
    keys_json: String,
    name: Option<String>,
    unique: bool,
    sparse: bool,
    expire_after_seconds: Option<i64>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<String, ConnectionError> {
    registry.with_mongo(&id, |s| {
        s.create_index(
            &database,
            &collection,
            &keys_json,
            name.as_deref(),
            unique,
            sparse,
            expire_after_seconds,
        )
    })
}

/// #2092: drop an index — behind the shared confirm in the UI.
#[tauri::command]
pub async fn mongo_drop_index(
    id: ConnectionId,
    database: String,
    collection: String,
    name: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<(), ConnectionError> {
    registry.with_mongo(&id, |s| s.drop_index(&database, &collection, &name))
}

/// #2092: per-collection doc counts and sizes — the tree's counts column.
#[tauri::command]
pub async fn mongo_collection_stats(
    id: ConnectionId,
    database: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<MongoCollectionStat>, ConnectionError> {
    registry.with_mongo(&id, |s| s.collection_stats(&database))
}

/// #2092: create a collection — the tree's create row.
#[tauri::command]
pub async fn mongo_create_collection(
    id: ConnectionId,
    database: String,
    collection: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<(), ConnectionError> {
    registry.with_mongo(&id, |s| s.create_collection(&database, &collection))
}

/// #2092: drop a collection — behind the shared confirm in the UI.
#[tauri::command]
pub async fn mongo_drop_collection(
    id: ConnectionId,
    database: String,
    collection: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<(), ConnectionError> {
    registry.with_mongo(&id, |s| s.drop_collection(&database, &collection))
}

#[tauri::command]
pub async fn redis_ping(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<String, ConnectionError> {
    registry.with_redis(&id, |s| s.ping())
}

/// #2270: the server's database list with per-db counts — the sidebar's
/// `Databases (N)` rows (Flutter connections_panel_redis parity).
#[tauri::command]
pub async fn redis_keyspace(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<RedisDbKeyspace>, ConnectionError> {
    registry.with_redis(&id, |s| s.keyspace())
}

/// The redis commands take an optional db (#2270): the sidebar picks it,
/// `None` keeps the connection's own db (the profile's index).
#[tauri::command]
pub async fn redis_scan(
    id: ConnectionId,
    db: Option<u16>,
    cursor: Option<u64>,
    pattern: Option<String>,
    count: Option<u32>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<RedisScanPage, ConnectionError> {
    registry.with_redis(&id, |s| {
        s.scan(
            db,
            cursor.unwrap_or(0),
            pattern.as_deref(),
            count.map(|n| n as usize),
        )
    })
}

/// #2291 S11: scan + typed metas in one round trip — the browser used
/// to pay two sequential IPCs per 80-key page.
#[tauri::command]
pub async fn redis_scan_page(
    id: ConnectionId,
    db: Option<u16>,
    cursor: Option<u64>,
    pattern: Option<String>,
    count: Option<u32>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<RedisScanPageWithMetas, ConnectionError> {
    registry.with_redis(&id, |s| {
        let page = s.scan(
            db,
            cursor.unwrap_or(0),
            pattern.as_deref(),
            count.map(|n| n as usize),
        )?;
        let metas = if page.keys.is_empty() {
            Vec::new()
        } else {
            s.types_and_ttls(db, &page.keys)?
        };
        Ok(RedisScanPageWithMetas {
            next_cursor: page.next_cursor,
            keys: page.keys,
            metas,
        })
    })
}

#[tauri::command]
pub async fn redis_get(
    id: ConnectionId,
    db: Option<u16>,
    key: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Option<String>, ConnectionError> {
    registry.with_redis(&id, |s| s.get(db, &key))
}

#[tauri::command]
pub async fn redis_set(
    id: ConnectionId,
    db: Option<u16>,
    key: String,
    value: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<(), ConnectionError> {
    registry.with_redis(&id, |s| s.set(db, &key, &value))
}

#[tauri::command]
pub async fn redis_key_metas(
    id: ConnectionId,
    db: Option<u16>,
    keys: Vec<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<RedisKeyMeta>, ConnectionError> {
    registry.with_redis(&id, |s| s.types_and_ttls(db, &keys))
}

#[tauri::command]
pub async fn redis_read_key(
    id: ConnectionId,
    db: Option<u16>,
    key: String,
    key_type: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<RedisKeyView, ConnectionError> {
    registry.with_redis(&id, |s| s.read_key(db, &key, key_type.as_deref()))
}

/// #2089 CLI console: runs one parsed command line and returns the
/// rendered reply (Flutter `RedisCliWorkspace` parity — the client
/// tokenizes, the host forwards). `db: None` targets the session's own db;
/// a typed `SELECT n` switches the console's tracked db (#2456: the client
/// passes the tracked db on every call, and the host re-SELECTs it, so the
/// switch survives the per-call reset).
#[tauri::command]
pub async fn redis_exec(
    id: ConnectionId,
    db: Option<u16>,
    args: Vec<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<RedisExecOutput, ConnectionError> {
    registry.with_redis(&id, |s| s.exec(db, &args))
}

/// #2088 delete key(s): one DEL for the whole set — the reply counts how
/// many keys existed. The browser's delete button, the key-row ✕ and the
/// tree folder's multi-delete all ride it.
#[tauri::command]
pub async fn redis_del(
    id: ConnectionId,
    db: Option<u16>,
    keys: Vec<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<i64, ConnectionError> {
    registry.with_redis(&id, |s| s.del(db, &keys))
}

/// #2088 TTL edit (Flutter `_setTtl` parity): seconds > 0 runs EXPIRE,
/// 0 clears the expiry with PERSIST; the reply carries the post-write
/// `Ttl` so the browser patches its label without a second round-trip.
#[tauri::command]
pub async fn redis_expire(
    id: ConnectionId,
    db: Option<u16>,
    key: String,
    seconds: i64,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Ttl, ConnectionError> {
    registry.with_redis(&id, |s| s.set_ttl(db, &key, seconds))
}

#[tauri::command]
pub fn profiles_list(
    store: State<'_, Arc<ProfileStore>>,
) -> Result<Vec<ConnectionProfile>, ProfileStoreError> {
    store.list()
}

/// #2107: the startup open error behind the recovery screen — `None` when
/// querya.db opened normally (the frontend boots past it).
#[tauri::command]
pub fn profiles_startup_error(store: State<'_, Arc<ProfileStore>>) -> Option<String> {
    store.startup_error().map(|e| e.to_string())
}

/// #2107 retry (Flutter recovery screen "Retry Opening").
#[tauri::command]
pub fn profiles_retry_open(store: State<'_, Arc<ProfileStore>>) -> Result<(), ProfileStoreError> {
    store.try_open()
}

/// #2107 unlock (Flutter "Unlock Database (Clear WAL)") — stale WAL/SHM/lock
/// sidecars out, then retry the open.
#[tauri::command]
pub fn profiles_unlock_database(
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), ProfileStoreError> {
    store.unlock_and_open()
}

/// #2107 backup (Flutter "Export / Backup querya.db") — returns the backup
/// file path; the store stays deferred (the user decides what is next).
#[tauri::command]
pub fn profiles_backup_database(
    store: State<'_, Arc<ProfileStore>>,
) -> Result<String, ProfileStoreError> {
    store.backup_database_file()
}

/// #2107 safe mode (Flutter "Start in Safe Mode") — move the store to a
/// fresh temp database and open it; the corrupt file stays on disk.
#[tauri::command]
pub fn profiles_safe_mode(store: State<'_, Arc<ProfileStore>>) -> Result<(), ProfileStoreError> {
    store.open_safe_mode()
}

#[tauri::command]
pub fn profiles_upsert(
    profile: ConnectionProfile,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<ConnectionProfile, ProfileStoreError> {
    let mut profile = profile;
    if profile.created_at.trim().is_empty() {
        profile = ConnectionProfile {
            created_at: profile.updated_at.clone(),
            ..profile
        };
    }
    // Every path that lands a mode in the store passes the same validator
    // the connect commands got (#2020 review).
    if let Some(raw) = profile.ssl_mode.as_deref() {
        let canonical = crate::connection::ssl::check_canonical(raw)
            .map_err(|m| ProfileStoreError::Invalid { message: m })?;
        profile.ssl_mode = Some(canonical);
    }
    profile.touch();
    store.upsert(&profile)?;
    Ok(profile)
}

#[tauri::command]
pub fn profiles_delete(
    id: String,
    store: State<'_, Arc<ProfileStore>>,
    secrets: State<'_, SharedSecretStore>,
) -> Result<bool, ProfileStoreError> {
    // Best-effort secret cleanup — profile row is source of truth for "gone".
    // Every slot: the DB password, the bastion secret (#2150) and the jump
    // chain (#2102). A failed delete is logged, not swallowed silently
    // (#2135): an orphaned keyring entry otherwise surfaces only at the
    // next login on that slot.
    // The log is stderr (same idiom as ssh_tunnel.rs) — in a packaged GUI it
    // usually lands nowhere, but routing it through a real sink is deferred
    // to the logging-epic decision on tauri-plugin-log vs a dedicated sink.
    for slot in [id.clone(), bastion_account(&id), bastion_jumps_account(&id)] {
        if let Err(e) = secrets.delete_password(&slot) {
            eprintln!("keyring delete (profile {slot}): {e}");
        }
    }
    store.delete(&id)
}

/// #2108: the SERVERS folders IPC — the profiles-store parity of Flutter's
/// `FoldersStorage`. The frontend generates the ids and runs the duplicate
/// check; these commands persist the outcome.
#[tauri::command]
pub fn folders_list(store: State<'_, Arc<ProfileStore>>) -> Result<Vec<Folder>, ProfileStoreError> {
    store.list_folders()
}

/// Insert or replace one folder — create and rename share this path (the
/// id keeps its slot on conflict).
#[tauri::command]
pub fn folders_upsert(
    id: String,
    name: String,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), ProfileStoreError> {
    store.upsert_folder(&id, &name)
}

#[tauri::command]
pub fn folders_delete(
    id: String,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<bool, ProfileStoreError> {
    store.delete_folder(&id)
}

/// #2081: the SQL query history IPC — the profiles-store parity of Flutter's
/// `SqlQueryHistoryRepository` (LocalDb `sql_query_history`). The favorites
/// stretch rides the same table as the `pinned` flag; `cap` (#2039) carries
/// the `historyMax` preference, `None` falls back to the store's
/// [crate::profiles::store::K_SQL_HISTORY_CAP].
#[tauri::command]
pub fn history_record(
    connection_id: String,
    sql_text: String,
    cap: Option<i64>,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), ProfileStoreError> {
    store.record_sql_history(&connection_id, &sql_text, cap)
}

#[tauri::command]
pub fn history_list(
    connection_id: String,
    limit: i64,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<Vec<SqlHistoryEntry>, ProfileStoreError> {
    store.list_sql_history(&connection_id, limit)
}

#[tauri::command]
pub fn history_clear(
    connection_id: String,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), ProfileStoreError> {
    store.clear_sql_history(&connection_id)
}

#[tauri::command]
pub fn history_set_pinned(
    id: i64,
    pinned: bool,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), ProfileStoreError> {
    store.set_sql_history_pinned(id, pinned)
}

/// #2108: the persisted recents — the newest-first id list the hero's
/// Recent section seeds from (Flutter `getRecentConnectionIds` parity).
#[tauri::command]
pub fn recent_connections(
    store: State<'_, Arc<ProfileStore>>,
) -> Result<Vec<String>, ProfileStoreError> {
    store.recent_connection_ids()
}

/// Record one connection as the most recently used (Flutter
/// `recordRecentConnection` parity — front-insert, cap five).
#[tauri::command]
pub fn record_recent_connection(
    id: String,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), ProfileStoreError> {
    store.record_recent_connection(&id)
}

/// Reconstruct the SSH bastion form for reconnects after a restart (#2150):
/// profile columns + the keyring secret slot. `Ok(None)` when no bastion is
/// persisted, so `ensureConnected` can fall back to a direct dial.
#[tauri::command]
pub fn profiles_bastion_form(
    id: String,
    store: State<'_, Arc<ProfileStore>>,
    secrets: State<'_, SharedSecretStore>,
) -> Result<Option<SshBastionForm>, ConnectionError> {
    let profile = store
        .get(&id)
        .map_err(|e| ConnectionError::io(e.to_string()))?;
    let Some(profile) = profile else {
        return Ok(None);
    };
    let Some(host) = profile.bastion_host.as_deref().filter(|h| !h.is_empty()) else {
        return Ok(None);
    };
    let secret = secrets
        .get_password(&bastion_account(&id))
        .map_err(|e| ConnectionError::io(format!("keyring read (bastion): {e}")))?;
    // #2102: the jump chain round-trips from its JSON slot; an unreadable
    // slot degrades to "no jumps" (logged) rather than failing the
    // reconstruction — the bastion form alone still reopens the tunnel.
    let jump_hosts = match secrets
        .get_password(&bastion_jumps_account(&id))
        .map_err(|e| ConnectionError::io(format!("keyring read (jumps): {e}")))?
    {
        Some(raw) => serde_json::from_str(&raw).unwrap_or_else(|e| {
            eprintln!("keyring read (jumps): decode failed: {e}");
            Vec::new()
        }),
        None => Vec::new(),
    };
    Ok(Some(SshBastionForm {
        host: host.to_owned(),
        port: profile.bastion_port.unwrap_or(22).max(1) as u16,
        username: profile.bastion_username.clone().unwrap_or_default(),
        auth_type: profile
            .bastion_auth
            .clone()
            .unwrap_or_else(|| "password".to_owned()),
        key_path: profile.bastion_key_path.clone(),
        secret,
        jump_hosts,
    }))
}

/// SQLite save+connect args — bundled IPC args like the server drivers
/// (keeps clippy under the too-many-arguments limit once `connection_string`
/// joins, #2101 follow-up).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectSqliteRequest {
    pub name: String,
    pub path: String,
    pub folder_id: Option<String>,
    pub id: Option<String>,
    pub read_only: Option<bool>,
    /// The from-URL intake's raw URI (#2101 follow-up); tri-state like the
    /// server commands — absent keeps, a blank clears (host-mode edit).
    #[serde(default)]
    pub connection_string: Option<String>,
}

/// Save (or update) a SQLite profile and open a live session under the same id.
#[tauri::command]
pub fn profiles_connect_sqlite(
    request: ConnectSqliteRequest,
    store: State<'_, Arc<ProfileStore>>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionProfile, ConnectionError> {
    let ConnectSqliteRequest {
        name,
        path,
        folder_id,
        id,
        read_only,
        connection_string,
    } = request;
    let display_name = {
        let t = name.trim();
        if t.is_empty() {
            path.clone()
        } else {
            t.to_owned()
        }
    };

    let mut profile = match id.filter(|s| !s.trim().is_empty()) {
        Some(existing_id) => store
            .get(&existing_id)
            .map_err(|e| ConnectionError::io(e.to_string()))?
            .map(|mut p| {
                p.name = display_name.clone();
                p.path = Some(path.clone());
                p.folder_id = folder_id.clone();
                p.driver = DriverKind::Sqlite;
                p
            })
            .unwrap_or_else(|| {
                let mut p = ConnectionProfile::new_sqlite(display_name.clone(), path.clone());
                p.id = existing_id;
                p.folder_id = folder_id.clone();
                p
            }),
        None => {
            let mut p = ConnectionProfile::new_sqlite(display_name, path.clone());
            p.folder_id = folder_id;
            p
        }
    };
    // Review: an absent flag keeps the persisted value; only an explicit
    // Some(false) downgrades a read-only profile.
    profile.read_only = read_only.unwrap_or(profile.read_only);
    // #2101 follow-up: the from-URL URI rides the profile; no injection —
    // a sqlite URI carries no userinfo password (and no keyring here).
    apply_connection_string(&mut profile, connection_string, None, false);
    profile.touch();
    store
        .upsert(&profile)
        .map_err(|e| ConnectionError::io(e.to_string()))?;

    if !registry.is_connected(&ConnectionId::from(profile.id.as_str())) {
        registry.connect(ConnectionConfig::Sqlite {
            path,
            id: Some(profile.id.clone()),
            read_only: profile.read_only,
        })?;
    }
    Ok(profile)
}

/// Save Postgres profile metadata (no password) and open a live session.
#[tauri::command]
pub fn profiles_connect_postgres(
    request: ConnectPostgresRequest,
    store: State<'_, Arc<ProfileStore>>,
    secrets: State<'_, SharedSecretStore>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionProfile, ConnectionError> {
    let ConnectPostgresRequest {
        name,
        host,
        port,
        database,
        user,
        password,
        clear_password,
        folder_id,
        id,
        tunnel_host,
        tunnel_port,
        ssh_enabled,
        ssh_bastion,
        ssl_mode,
        connection_string,
    } = request;

    // A pasted full URL persists without userinfo; its credentials fill the
    // form fields they supply and the password joins the keyring path (#2021).
    let creds = url_creds(&host);
    let stored_host = strip_userinfo(&host);
    let user = if user.trim().is_empty() {
        creds.as_ref().and_then(|c| c.0.clone()).unwrap_or(user)
    } else {
        user
    };
    let password = password.or_else(|| creds.as_ref().and_then(|c| c.1.clone()));

    // Tri-state like ssh_enabled (#2029 review): absent keeps whatever the
    // profile persists; blank counts as absent.
    let ssl_mode = ssl_mode
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty());
    // Validate AND normalize BEFORE persisting: the profile lands via upsert
    // below, the driver mapping only later at connect time (#2020 review).
    let ssl_mode = match ssl_mode.as_deref() {
        Some(raw) => Some(
            crate::connection::ssl::check_canonical(raw)
                .map_err(ConnectionError::invalid_config)?,
        ),
        None => None,
    };

    // #2101: an unnamed connection takes the #1257 name — the pasted URL's
    // host:port when the host field carries one, the fields format otherwise.
    // The name is computed from the STRIPPED host: it must agree with the
    // host column the profile persists (the userinfo carries no identity).
    let display_name = {
        let t = name.trim();
        if t.is_empty() {
            url_naming::default_connection_name(
                &DriverKind::Postgres,
                &stored_host,
                port,
                &database,
            )
        } else {
            t.to_owned()
        }
    };

    let mut profile = match id.filter(|s| !s.trim().is_empty()) {
        Some(existing_id) => store
            .get(&existing_id)
            .map_err(|e| ConnectionError::io(e.to_string()))?
            .map(|mut p| {
                p.name = display_name.clone();
                p.host = Some(stored_host.clone());
                p.port = Some(i64::from(port));
                p.database_name = Some(database.clone());
                p.username = Some(user.clone());
                p.folder_id = folder_id.clone();
                p.driver = DriverKind::Postgres;
                p.path = None;
                p
            })
            .unwrap_or_else(|| {
                let mut p = ConnectionProfile::new_postgres(
                    display_name.clone(),
                    stored_host.clone(),
                    port,
                    database.clone(),
                    user.clone(),
                );
                p.id = existing_id;
                p.folder_id = folder_id.clone();
                p
            }),
        None => {
            let mut p = ConnectionProfile::new_postgres(
                display_name,
                stored_host.clone(),
                port,
                database.clone(),
                user.clone(),
            );
            p.folder_id = folder_id;
            p
        }
    };
    if let Some(v) = ssh_enabled {
        profile.ssh_enabled = v;
    }
    persist_bastion(&mut profile, ssh_bastion.as_ref(), &secrets)?;
    if let Some(v) = ssl_mode {
        profile.ssl_mode = Some(v);
    }
    // #2101 follow-up: the from-URL raw URI rides the profile — the
    // effective password (typed / credential-derived / keyring-saved) gets
    // injected into its userinfo; a blank clears it (host-mode edit).
    // A cleared secret has no effective password to inject (#2412).
    let inject_pw = if clear_password && password.is_none() {
        None
    } else {
        password
            .clone()
            .or_else(|| secrets.get_password(&profile.id).ok().flatten())
    };
    apply_connection_string(
        &mut profile,
        connection_string,
        inject_pw.as_deref(),
        clear_password,
    );
    profile.touch();
    store
        .upsert(&profile)
        .map_err(|e| ConnectionError::io(e.to_string()))?;

    // Resolve password: explicit form value wins; else OS keyring (#1878).
    // #2412: the keyring merge with clear semantics — the edit-save
    // must not resurrect a secret the user explicitly removed.
    let password = merge_password(&secrets, &profile.id, password, clear_password)?;

    // An open SSH forward is the connect target; the profile keeps the real
    // remote host/port so reconnects can reopen the tunnel (#2029).
    let connect_host = tunnel_host.unwrap_or_else(|| stored_host.clone());
    let connect_port = tunnel_port.unwrap_or(port);
    if !registry.is_connected(&ConnectionId::from(profile.id.as_str())) {
        registry.connect(ConnectionConfig::Postgres {
            host: connect_host,
            port: connect_port,
            database,
            user,
            password,
            id: Some(profile.id.clone()),
            ssl_mode: profile.ssl_mode.clone(),
        })?;
    }
    Ok(profile)
}

/// Save MySQL profile metadata (no password) and open a live session.
#[tauri::command]
pub fn profiles_connect_mysql(
    request: ConnectMysqlRequest,
    store: State<'_, Arc<ProfileStore>>,
    secrets: State<'_, SharedSecretStore>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionProfile, ConnectionError> {
    let ConnectMysqlRequest {
        name,
        host,
        port,
        database,
        user,
        password,
        clear_password,
        folder_id,
        id,
        tunnel_host,
        tunnel_port,
        ssh_enabled,
        ssh_bastion,
        ssl_mode,
        connection_string,
    } = request;

    // A pasted full URL persists without userinfo; its credentials fill the
    // form fields they supply and the password joins the keyring path (#2021).
    let creds = url_creds(&host);
    let stored_host = strip_userinfo(&host);
    let user = if user.trim().is_empty() {
        creds.as_ref().and_then(|c| c.0.clone()).unwrap_or(user)
    } else {
        user
    };
    let password = password.or_else(|| creds.as_ref().and_then(|c| c.1.clone()));

    // Tri-state like ssh_enabled (#2029 review): absent keeps whatever the
    // profile persists; blank counts as absent.
    let ssl_mode = ssl_mode
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty());
    // Validate AND normalize BEFORE persisting: the profile lands via upsert
    // below, the driver mapping only later at connect time (#2020 review).
    let ssl_mode = match ssl_mode.as_deref() {
        Some(raw) => Some(
            crate::connection::ssl::check_canonical(raw)
                .map_err(ConnectionError::invalid_config)?,
        ),
        None => None,
    };

    // #2101: the #1257 name — see profiles_connect_postgres.
    let display_name = {
        let t = name.trim();
        if t.is_empty() {
            url_naming::default_connection_name(&DriverKind::Mysql, &stored_host, port, &database)
        } else {
            t.to_owned()
        }
    };

    let mut profile = match id.filter(|s| !s.trim().is_empty()) {
        Some(existing_id) => store
            .get(&existing_id)
            .map_err(|e| ConnectionError::io(e.to_string()))?
            .map(|mut p| {
                p.name = display_name.clone();
                p.host = Some(stored_host.clone());
                p.port = Some(i64::from(port));
                p.database_name = Some(database.clone());
                p.username = Some(user.clone());
                p.folder_id = folder_id.clone();
                p.driver = DriverKind::Mysql;
                p.path = None;
                p
            })
            .unwrap_or_else(|| {
                let mut p = ConnectionProfile::new_mysql(
                    display_name.clone(),
                    stored_host.clone(),
                    port,
                    database.clone(),
                    user.clone(),
                );
                p.id = existing_id;
                p.folder_id = folder_id.clone();
                p
            }),
        None => {
            let mut p = ConnectionProfile::new_mysql(
                display_name,
                stored_host.clone(),
                port,
                database.clone(),
                user.clone(),
            );
            p.folder_id = folder_id;
            p
        }
    };
    if let Some(v) = ssh_enabled {
        profile.ssh_enabled = v;
    }
    persist_bastion(&mut profile, ssh_bastion.as_ref(), &secrets)?;
    if let Some(v) = ssl_mode {
        profile.ssl_mode = Some(v);
    }
    // #2101 follow-up: the from-URL raw URI rides the profile — the
    // effective password (typed / credential-derived / keyring-saved) gets
    // injected into its userinfo; a blank clears it (host-mode edit).
    // A cleared secret has no effective password to inject (#2412).
    let inject_pw = if clear_password && password.is_none() {
        None
    } else {
        password
            .clone()
            .or_else(|| secrets.get_password(&profile.id).ok().flatten())
    };
    apply_connection_string(
        &mut profile,
        connection_string,
        inject_pw.as_deref(),
        clear_password,
    );
    profile.touch();
    store
        .upsert(&profile)
        .map_err(|e| ConnectionError::io(e.to_string()))?;

    // #2412: the keyring merge with clear semantics — the edit-save
    // must not resurrect a secret the user explicitly removed.
    let password = merge_password(&secrets, &profile.id, password, clear_password)?;

    // An open SSH forward is the connect target; the profile keeps the real
    // remote host/port so reconnects can reopen the tunnel (#2029).
    let connect_host = tunnel_host.unwrap_or_else(|| stored_host.clone());
    let connect_port = tunnel_port.unwrap_or(port);
    if !registry.is_connected(&ConnectionId::from(profile.id.as_str())) {
        registry.connect(ConnectionConfig::Mysql {
            host: connect_host,
            port: connect_port,
            database,
            user,
            password,
            id: Some(profile.id.clone()),
            ssl_mode: profile.ssl_mode.clone(),
        })?;
    }
    Ok(profile)
}

/// Save Redis profile metadata (no password) and open a live session.
#[tauri::command]
pub fn profiles_connect_redis(
    request: ConnectRedisRequest,
    store: State<'_, Arc<ProfileStore>>,
    secrets: State<'_, SharedSecretStore>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionProfile, ConnectionError> {
    let ConnectRedisRequest {
        name,
        host,
        port,
        database,
        username,
        password,
        clear_password,
        ssl_mode,
        folder_id,
        id,
        tunnel_host,
        tunnel_port,
        ssh_enabled,
        ssh_bastion,
        connection_string,
    } = request;

    // A non-numeric index is a config error, not a silent db 0 (#2135).
    let raw_db = database.as_deref().unwrap_or("0").trim();
    let db: u8 = raw_db.parse().map_err(|_| {
        ConnectionError::invalid_config(format!(
            "redis database index must be 0..255, got {raw_db:?}"
        ))
    })?;
    let user = username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    // A pasted full URL persists without userinfo; its credentials fill the
    // form fields they supply and the password joins the keyring path (#2021).
    let creds = url_creds(&host);
    let stored_host = strip_userinfo(&host);
    let user = user.or_else(|| creds.as_ref().and_then(|c| c.0.clone()));
    let password = password.or_else(|| creds.as_ref().and_then(|c| c.1.clone()));

    // Tri-state like ssh_enabled (#2029 review): absent keeps whatever the
    // profile persists; blank counts as absent.
    let ssl_mode = ssl_mode
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty());
    // #2101: validate AND normalize BEFORE persisting (the pg/mysql shape,
    // #2020 review) — the profile lands via upsert below.
    let ssl_mode = match ssl_mode.as_deref() {
        Some(raw) => Some(
            crate::connection::ssl::check_canonical(raw)
                .map_err(ConnectionError::invalid_config)?,
        ),
        None => None,
    };

    // #2101: the #1257 name — see profiles_connect_postgres.
    let display_name = {
        let t = name.trim();
        if t.is_empty() {
            url_naming::default_connection_name(
                &DriverKind::Redis,
                &stored_host,
                port,
                &db.to_string(),
            )
        } else {
            t.to_owned()
        }
    };

    let mut profile = match id.filter(|s| !s.trim().is_empty()) {
        Some(existing_id) => store
            .get(&existing_id)
            .map_err(|e| ConnectionError::io(e.to_string()))?
            .map(|mut p| {
                p.name = display_name.clone();
                p.host = Some(stored_host.clone());
                p.port = Some(i64::from(port));
                p.database_name = Some(db.to_string());
                p.username = user.clone();
                p.folder_id = folder_id.clone();
                p.driver = DriverKind::Redis;
                p.path = None;
                p
            })
            .unwrap_or_else(|| {
                let mut p = ConnectionProfile::new_redis(
                    display_name.clone(),
                    stored_host.clone(),
                    port,
                    db,
                    user.clone(),
                );
                p.id = existing_id;
                p.folder_id = folder_id.clone();
                p
            }),
        None => {
            let mut p = ConnectionProfile::new_redis(
                display_name,
                stored_host.clone(),
                port,
                db,
                user.clone(),
            );
            p.folder_id = folder_id;
            p
        }
    };
    if let Some(v) = ssh_enabled {
        profile.ssh_enabled = v;
    }
    persist_bastion(&mut profile, ssh_bastion.as_ref(), &secrets)?;
    if let Some(v) = ssl_mode {
        profile.ssl_mode = Some(v);
    }
    // #2101 follow-up: the from-URL raw URI rides the profile — the
    // effective password (typed / credential-derived / keyring-saved) gets
    // injected into its userinfo; a blank clears it (host-mode edit).
    // A cleared secret has no effective password to inject (#2412).
    let inject_pw = if clear_password && password.is_none() {
        None
    } else {
        password
            .clone()
            .or_else(|| secrets.get_password(&profile.id).ok().flatten())
    };
    apply_connection_string(
        &mut profile,
        connection_string,
        inject_pw.as_deref(),
        clear_password,
    );
    profile.touch();
    store
        .upsert(&profile)
        .map_err(|e| ConnectionError::io(e.to_string()))?;

    // #2412: the keyring merge with clear semantics — the edit-save
    // must not resurrect a secret the user explicitly removed.
    let password = merge_password(&secrets, &profile.id, password, clear_password)?;

    // An open SSH forward is the connect target; the profile keeps the real
    // remote host/port so reconnects can reopen the tunnel (#2029).
    let connect_host = tunnel_host.unwrap_or_else(|| stored_host.clone());
    let connect_port = tunnel_port.unwrap_or(port);
    if !registry.is_connected(&ConnectionId::from(profile.id.as_str())) {
        registry.connect(ConnectionConfig::Redis {
            host: connect_host,
            port: connect_port,
            password,
            username: user,
            db: Some(db),
            id: Some(profile.id.clone()),
            // #2415: the persisted canonical mode rides into the session —
            // the same flow pg/mysql have used since #2020.
            ssl_mode: profile.ssl_mode.clone(),
        })?;
    }
    Ok(profile)
}

/// Save Mongo profile metadata (no password) and open a live session.
#[tauri::command]
pub fn profiles_connect_mongo(
    request: ConnectMongoRequest,
    store: State<'_, Arc<ProfileStore>>,
    secrets: State<'_, SharedSecretStore>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ConnectionProfile, ConnectionError> {
    let ConnectMongoRequest {
        name,
        host,
        port,
        database,
        username,
        password,
        clear_password,
        auth_source,
        ssl_mode,
        folder_id,
        id,
        tunnel_host,
        tunnel_port,
        ssh_enabled,
        ssh_bastion,
        connection_string,
    } = request;

    let database = {
        let t = database.trim();
        if t.is_empty() {
            "querya".to_owned()
        } else {
            t.to_owned()
        }
    };
    let user = username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let auth = auth_source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    // A pasted full URL persists without userinfo; its credentials fill the
    // form fields they supply and the password joins the keyring path (#2021).
    let creds = url_creds(&host);
    let stored_host = strip_userinfo(&host);
    let user = user.or_else(|| creds.as_ref().and_then(|c| c.0.clone()));
    let password = password.or_else(|| creds.as_ref().and_then(|c| c.1.clone()));

    // Tri-state like ssh_enabled (#2029 review): absent keeps whatever the
    // profile persists; blank counts as absent.
    let ssl_mode = ssl_mode
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty());
    // #2101: validate AND normalize BEFORE persisting (the pg/mysql shape,
    // #2020 review) — the profile lands via upsert below.
    let ssl_mode = match ssl_mode.as_deref() {
        Some(raw) => Some(
            crate::connection::ssl::check_canonical(raw)
                .map_err(ConnectionError::invalid_config)?,
        ),
        None => None,
    };

    // #2101: the #1257 name — see profiles_connect_postgres.
    let display_name = {
        let t = name.trim();
        if t.is_empty() {
            url_naming::default_connection_name(&DriverKind::Mongo, &stored_host, port, &database)
        } else {
            t.to_owned()
        }
    };

    let mut profile = match id.filter(|s| !s.trim().is_empty()) {
        Some(existing_id) => store
            .get(&existing_id)
            .map_err(|e| ConnectionError::io(e.to_string()))?
            .map(|mut p| {
                p.name = display_name.clone();
                p.host = Some(stored_host.clone());
                p.port = Some(i64::from(port));
                p.database_name = Some(database.clone());
                p.username = user.clone();
                p.folder_id = folder_id.clone();
                p.driver = DriverKind::Mongo;
                p.path = None;
                p
            })
            .unwrap_or_else(|| {
                let mut p = ConnectionProfile::new_mongo(
                    display_name.clone(),
                    stored_host.clone(),
                    port,
                    database.clone(),
                    user.clone(),
                );
                p.id = existing_id;
                p.folder_id = folder_id.clone();
                p
            }),
        None => {
            let mut p = ConnectionProfile::new_mongo(
                display_name,
                stored_host.clone(),
                port,
                database.clone(),
                user.clone(),
            );
            p.folder_id = folder_id;
            p
        }
    };
    if let Some(v) = ssh_enabled {
        profile.ssh_enabled = v;
    }
    persist_bastion(&mut profile, ssh_bastion.as_ref(), &secrets)?;
    if let Some(v) = ssl_mode {
        profile.ssl_mode = Some(v);
    }
    // #2101 follow-up: the from-URL raw URI rides the profile — the
    // effective password (typed / credential-derived / keyring-saved) gets
    // injected into its userinfo; a blank clears it (host-mode edit).
    // A cleared secret has no effective password to inject (#2412).
    let inject_pw = if clear_password && password.is_none() {
        None
    } else {
        password
            .clone()
            .or_else(|| secrets.get_password(&profile.id).ok().flatten())
    };
    apply_connection_string(
        &mut profile,
        connection_string,
        inject_pw.as_deref(),
        clear_password,
    );
    profile.touch();
    store
        .upsert(&profile)
        .map_err(|e| ConnectionError::io(e.to_string()))?;

    // #2412: the keyring merge with clear semantics — the edit-save
    // must not resurrect a secret the user explicitly removed.
    let password = merge_password(&secrets, &profile.id, password, clear_password)?;

    // An open SSH forward is the connect target; the profile keeps the real
    // remote host/port so reconnects can reopen the tunnel (#2029).
    let connect_host = tunnel_host.unwrap_or_else(|| stored_host.clone());
    let connect_port = tunnel_port.unwrap_or(port);
    if !registry.is_connected(&ConnectionId::from(profile.id.as_str())) {
        registry.connect(ConnectionConfig::Mongo {
            host: connect_host,
            port: connect_port,
            database,
            username: user,
            password,
            auth_source: auth,
            id: Some(profile.id.clone()),
            // #2415: the persisted canonical mode rides into the session.
            ssl_mode: profile.ssl_mode.clone(),
        })?;
    }
    Ok(profile)
}

#[tauri::command]
pub fn db_disconnect(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<(), ConnectionError> {
    registry.disconnect(&id)
}

#[tauri::command]
pub fn db_is_connected(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> bool {
    registry.is_connected(&id)
}

/// #2101: the Test Connection outcome — the feedback surface's input.
/// `ok` with the round-trip `latency_ms`, or the driver's `error` text.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestOutcome {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The probe per driver — the Flutter `testConnection` shape (connect →
/// probe → disconnect): SQLite/PG/MySQL run `SELECT 1`, Redis and Mongo
/// PING. The session is ephemeral: a fresh id, torn down on every path.
fn probe_session(id: &ConnectionId, registry: &ConnectionRegistry) -> ConnectionResult<()> {
    match registry.driver_of(id) {
        Some(DriverKind::Sqlite) => registry.with_sqlite(id, |s| {
            s.with_connection(|c| {
                c.query_row("SELECT 1", [], |_| Ok(()))?;
                Ok(())
            })
        }),
        Some(DriverKind::Postgres) => registry.with_postgres(id, |s| {
            s.with_pool(|pool| {
                let pool = pool.clone();
                crate::connection::runtime::block_on_handed_off(async move {
                    sqlx::query("SELECT 1").execute(&pool).await.map_err(|e| {
                        ConnectionError::driver(DriverKind::Postgres, e.to_string())
                    })?;
                    Ok(())
                })
            })
        }),
        Some(DriverKind::Mysql) => registry.with_mysql(id, |s| {
            s.with_pool(|pool| {
                let pool = pool.clone();
                crate::connection::runtime::block_on_handed_off(async move {
                    sqlx::query("SELECT 1")
                        .execute(&pool)
                        .await
                        .map_err(|e| ConnectionError::driver(DriverKind::Mysql, e.to_string()))?;
                    Ok(())
                })
            })
        }),
        Some(DriverKind::Redis) => registry.with_redis(id, |s| s.ping().map(|_| ())),
        Some(DriverKind::Mongo) => registry.with_mongo(id, |s| s.ping().map(|_| ())),
        None => Err(ConnectionError::io("probe: the session vanished")),
        Some(other) => Err(ConnectionError::UnsupportedDriver { driver: other }),
    }
}

/// The ephemeral open → probe → close round trip behind Test Connection
/// (#2101). The latency covers connect + probe; the profile store and the
/// registry's live sessions are untouched — the session gets a fresh id
/// and is disconnected on every path, probe success or failure.
fn run_connection_test(
    config: ConnectionConfig,
    registry: &ConnectionRegistry,
) -> ConnectionTestOutcome {
    let started = std::time::Instant::now();
    let id = match registry.connect(config) {
        Ok(id) => id,
        Err(e) => {
            return ConnectionTestOutcome {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(e.to_string()),
            };
        }
    };
    let probe = probe_session(&id, registry);
    let latency_ms = started.elapsed().as_millis() as u64;
    let _ = registry.disconnect(&id);
    match probe {
        Ok(()) => ConnectionTestOutcome {
            ok: true,
            latency_ms,
            error: None,
        },
        Err(e) => ConnectionTestOutcome {
            ok: false,
            latency_ms,
            error: Some(e.to_string()),
        },
    }
}

/// #2103: resolve the SAVED secret for an edit-mode Test Connection — the
/// edit form never shows the stored password, so a blank field means "the
/// saved one" (Flutter `secretsForConnectionTest`'s useSavedPassword).
/// Without this the probe fails with *authentication failed* for a correct
/// password. The id then drops either way: the probe session stays
/// ephemeral, and a live session under the same id would collide
/// (#2281 R7 — connect() rejects an existing id).
fn apply_saved_test_secret(
    config: &mut ConnectionConfig,
    secrets: &SharedSecretStore,
) -> Result<(), ConnectionError> {
    let id = match config {
        ConnectionConfig::Sqlite { .. } => return Ok(()),
        ConnectionConfig::Postgres { id, .. } => id.clone(),
        ConnectionConfig::Mysql { id, .. } => id.clone(),
        ConnectionConfig::Redis { id, .. } => id.clone(),
        ConnectionConfig::Mongo { id, .. } => id.clone(),
    };
    let Some(id) = id.filter(|s| !s.trim().is_empty()) else {
        return Ok(());
    };
    let blank = match config {
        ConnectionConfig::Postgres { password, .. } => password.is_none(),
        ConnectionConfig::Mysql { password, .. } => password.is_none(),
        ConnectionConfig::Redis { password, .. } => password.is_none(),
        ConnectionConfig::Mongo { password, .. } => password.is_none(),
        ConnectionConfig::Sqlite { .. } => false,
    };
    if blank {
        let saved = secrets
            .get_password(&id)
            .map_err(|e| ConnectionError::io(format!("keyring read (test): {e}")))?;
        if let Some(p) = saved {
            match config {
                ConnectionConfig::Postgres { password, .. } => *password = Some(p),
                ConnectionConfig::Mysql { password, .. } => *password = Some(p),
                ConnectionConfig::Redis { password, .. } => *password = Some(p),
                ConnectionConfig::Mongo { password, .. } => *password = Some(p),
                ConnectionConfig::Sqlite { .. } => {}
            }
        }
    }
    match config {
        ConnectionConfig::Sqlite { id, .. } => *id = None,
        ConnectionConfig::Postgres { id, .. } => *id = None,
        ConnectionConfig::Mysql { id, .. } => *id = None,
        ConnectionConfig::Redis { id, .. } => *id = None,
        ConnectionConfig::Mongo { id, .. } => *id = None,
    }
    Ok(())
}

/// Async on purpose (the #2042 lesson): the probe is a network round trip,
/// so it blocks a `tauri::async_runtime` worker, not the GTK main thread.
/// That worker is an ENTERED tokio context, so the drivers enter their own
/// runtime via `connection::runtime::block_on_handed_off` — the plain
/// `block_on` this used to call panicked in `enter_runtime` there (#2267),
/// the panic killed the task before the invoke promise settled, and Test
/// Connection spun on «Testing…» forever for PG/MySQL/Mongo (#2454).
#[tauri::command]
pub async fn db_test_connection(
    mut config: ConnectionConfig,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
    secrets: State<'_, SharedSecretStore>,
) -> Result<ConnectionTestOutcome, ConnectionError> {
    apply_saved_test_secret(&mut config, &secrets)?;
    Ok(run_connection_test(config, &registry))
}

/// Async on purpose (the #2042 lesson, R1a): a sync command runs inline on
/// the GTK main thread, so a tree load for PG/MySQL was a synchronous
/// network round-trip per node with the window repaint frozen until the
/// server answered. Async command bodies block a `tauri::async_runtime`
/// worker instead — the drivers enter their own `querya-sqlx` runtime via
/// `connection::runtime::block_on`, rusqlite is plain sync, so nothing nests
/// the same runtime. The frontend `invoke` promise is unchanged.
/// Universal object tree: `parent_id = null` → schemas; schema → relations; table/view → columns.
#[tauri::command]
pub async fn db_list_children(
    id: ConnectionId,
    parent_id: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<SqlObjectNode>, ConnectionError> {
    registry.list_children(&id, parent_id.as_deref())
}

/// Describe a table/view by stable object id (`sqlite:table:main:users`).
#[tauri::command]
pub async fn db_describe_object(
    id: ConnectionId,
    object_id: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<TableSchema, ConnectionError> {
    registry.describe_object(&id, &object_id)
}

/// Table/view DDL text (#2104 — the Flutter DDL dialog parity): sqlite
/// reads `sqlite_master.sql`, mysql runs `SHOW CREATE`, postgres answers
/// `pg_get_viewdef` (views) or an assembled CREATE TABLE (tables).
/// Async on purpose (the #2042 lesson): the pg/mysql round trip must not
/// freeze the window repaint like a sync command would.
#[tauri::command]
pub async fn db_object_ddl(
    id: ConnectionId,
    object_id: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<String, ConnectionError> {
    registry.object_ddl(&id, &object_id)
}

/// Postgres function / sequence / index / trigger / type detail (or schema listing).
#[tauri::command]
pub async fn db_postgres_object_detail(
    id: ConnectionId,
    object_id: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<PostgresObjectDetail, ConnectionError> {
    registry.postgres_object_detail(&id, &object_id)
}

/// MySQL function / procedure detail (#2109).
#[tauri::command]
pub async fn db_mysql_object_detail(
    id: ConnectionId,
    object_id: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<MysqlObjectDetail, ConnectionError> {
    registry.mysql_object_detail(&id, &object_id)
}

/// Postgres overview stats (#2109) — the per-database rows ride inside
/// `PostgresOverview.databases`.
#[tauri::command]
pub async fn db_postgres_overview(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<PostgresOverview, ConnectionError> {
    registry.postgres_overview(&id)
}

/// MySQL overview stats (#2109).
#[tauri::command]
pub async fn db_mysql_overview(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<MySqlOverview, ConnectionError> {
    registry.mysql_overview(&id)
}

/// Shim: schema names via object tree roots. (#2109: the PG tree root is
/// the database level now — for PG this shim answers database names.)
#[tauri::command]
pub fn db_list_schemas(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<String>, ConnectionError> {
    Ok(registry
        .list_children(&id, None)?
        .into_iter()
        .map(|n| n.name)
        .collect())
}

/// Shim: flat tables/views under `main` (legacy callers).
#[tauri::command]
pub fn db_list_tables(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<SchemaObject>, ConnectionError> {
    // #2292 M2: the schema lookup was a whole list_children just to find
    // "main" — sqlite's main id is derivable, so the shim spends ONE
    // list_children there. Other drivers keep the scan (their legacy
    // callers were sqlite anyway).
    let main_id = if registry.driver_of(&id) == Some(DriverKind::Sqlite) {
        Some(crate::connection::schema_id(
            DriverKind::Sqlite,
            None,
            "main",
        ))
    } else {
        registry
            .list_children(&id, None)?
            .into_iter()
            .find(|n| n.name == "main")
            .map(|n| n.id)
    };
    let Some(main_id) = main_id else {
        return Err(ConnectionError::invalid_config(
            "sqlite schema main missing",
        ));
    };
    Ok(registry
        .list_children(&id, Some(&main_id))?
        .into_iter()
        .filter_map(|n| {
            let kind = match n.kind {
                SqlObjectKind::Table => SchemaObjectKind::Table,
                SqlObjectKind::View => SchemaObjectKind::View,
                _ => return None,
            };
            Some(SchemaObject {
                name: n.name,
                kind,
                schema: n.schema,
            })
        })
        .collect())
}

/// Shim: columns by table/view name (legacy callers).
#[tauri::command]
pub fn db_list_columns(
    id: ConnectionId,
    table: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<TableSchema, ConnectionError> {
    registry.with_sqlite(&id, |s| s.list_columns(&table))
}

/// SQLite Overview / Database Info (Flutter `SqliteOverviewTab`).
#[tauri::command]
pub async fn db_sqlite_overview(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<SqliteOverview, ConnectionError> {
    registry.with_sqlite(&id, |s| s.database_overview())
}

/// ER diagram catalog: tables/views + FK edges (optional neighbourhood).
///
/// `object_id` (#2109): when the ERD was opened from a tree object, its
/// id routes the catalog load to that object's PG database — the
/// connection-level call (no object id) keeps the connection's own
/// database, matching the Flutter workspace-scoped ERD parity.
#[tauri::command]
pub async fn db_erd_schema(
    id: ConnectionId,
    schema: Option<String>,
    focus: Option<String>,
    depth: Option<u32>,
    object_id: Option<String>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ErdSchema, ConnectionError> {
    let database = match object_id.as_deref() {
        Some(oid) => registry.database_for_object(&id, oid)?,
        None => None,
    };
    registry.erd_schema(
        &id,
        schema.as_deref(),
        focus.as_deref(),
        depth,
        database.as_deref(),
    )
}

/// The stored ER diagram layout JSON for one connection + scope (#2093),
/// or null when never saved — Flutter `LocalDbErdLayoutStore.read` parity.
#[tauri::command]
pub fn erd_layout_read(
    id: String,
    scope: String,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<Option<String>, ProfileStoreError> {
    store.read_erd_layout(&id, &scope)
}

/// Insert or replace the stored ER diagram layout JSON (#2093). The payload
/// is the TS side's `v1` document; Rust stores it verbatim.
#[tauri::command]
pub fn erd_layout_write(
    id: String,
    scope: String,
    payload: String,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), ProfileStoreError> {
    store.write_erd_layout(&id, &scope, &payload)
}

/// Execute SQL and stream `QueryEvent` batches over `on_event`.
/// Failures return as the invoke `Err` only (no dual channel `Error` event).
///
/// Pass `confirmed: true` after the UI acknowledged a
/// [`ConnectionError::NeedsConfirmation`] for DROP / TRUNCATE / unconditional
/// DELETE|UPDATE.
///
/// Async on purpose: a sync command runs inline on the GTK main thread, so the
/// whole stream (decode + channel sends) froze window repaints and delayed the
/// first chunk until the query finished. The async command body blocks a
/// `tauri::async_runtime` worker instead — the drivers enter their own
/// `querya-sqlx` runtime via `connection::runtime::block_on`, and rusqlite is
/// plain sync, so nothing nests the same runtime.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // #2039: timeout_secs joined the limit/confirm/options set
pub async fn db_execute_query(
    id: ConnectionId,
    sql: String,
    limit: Option<u32>,
    // #2039: the per-driver statement budget from the preferences —
    // `Some(secs)`; the UI sends `0` for its "No limit" option. Absent
    // (MCP and friends) → the global default (#2022).
    timeout_secs: Option<u64>,
    confirmed: Option<bool>,
    // #2109: the selected object's id — a db-scoped PG id routes the
    // stream to that database's pool (table previews under a
    // non-default database). Absent → the connection's own database.
    object_id: Option<String>,
    on_event: Channel<crate::connection::QueryEvent>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<(), ConnectionError> {
    let limit = limit.map(|n| n as usize);
    let confirmed = confirmed.unwrap_or(false);
    let database = match object_id.as_deref() {
        Some(oid) => registry.database_for_object(&id, oid)?,
        None => None,
    };
    // The UI stream handle keeps write access — DML runs here too
    // (#2026; MCP passes read_only=true from its own call site).
    // #2267: the closure is owned + Send — the hand-off future outlives
    // this frame, so the channel moves in instead of being borrowed.
    // #2036: the stream's cancel flag — `db_cancel_query` sets it while
    // this query runs; the registry forgets it when the stream ends.
    let cancel = registry.register_cancel(&id);
    let outcome = registry.execute_query(
        &id,
        &sql,
        limit,
        timeout_secs,
        confirmed,
        false,
        database.as_deref(),
        Some(Arc::clone(&cancel)),
        move |ev| {
            on_event
                .send(ev)
                .map_err(|e| ConnectionError::io(format!("query channel closed: {e}")))
        },
    );
    registry.clear_cancel(&id, &cancel);
    outcome
}

/// #2036: cancels the connection's running UI query — the driver reacts
/// (pg cancel key / mysql KILL QUERY / sqlite interrupt) and the stream
/// ends; `false` when no stream is running for the connection.
#[tauri::command]
pub fn db_cancel_query(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> bool {
    registry.request_cancel(&id)
}

/// Apply frontend staging edits in a single transaction (#1891).
/// Async on purpose (the #2042 lesson): a sync apply ran inline on the GTK
/// main thread, so a large-table apply froze window repaints for the whole
/// transaction. The async body blocks a `tauri::async_runtime` worker —
/// the drivers enter their own runtime via `connection::runtime::block_on`,
/// rusqlite stays plain sync.
#[tauri::command]
pub async fn db_apply_staging(
    request: StagingApplyRequest,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<ApplyResult, ConnectionError> {
    apply_staging_request(&registry, request)
}

/// Generate the DML preview dialog's plan WITHOUT applying (#2087) — the
/// dialog's confirm re-applies through `db_apply_staging`, carrying the
/// (possibly edited) statements in `script_statements`. Async on purpose,
/// like the apply: the pg/mysql column-type reads must not freeze the
/// window repaint.
#[tauri::command]
pub async fn db_preview_staging(
    request: StagingApplyRequest,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<StagingPreview, ConnectionError> {
    preview_staging_request(&registry, request)
}

/// #2087: table schema by NAME — the SQL workspace resolves a query's
/// target table's primary keys without a tree selection.
#[tauri::command]
pub async fn db_grid_schema(
    id: ConnectionId,
    schema: Option<String>,
    table: String,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<TableSchema, ConnectionError> {
    registry.grid_schema(&id, schema.as_deref(), &table)
}

/// #2100: the QuickSwitcher's row-count batch for a live connection —
/// one catalog read per driver instead of a COUNT round trip per row.
/// Async on purpose (the #2042 lesson): the pg/mysql reads must not
/// freeze the window repaint like a sync command would.
#[tauri::command]
pub async fn db_table_row_counts(
    id: ConnectionId,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
) -> Result<Vec<RelationRowCount>, ConnectionError> {
    registry.table_row_counts(&id)
}

/// Open a local SSH forward (`ssh -L`) for SQL drivers behind a bastion (#1894).
#[tauri::command]
pub fn ssh_tunnel_open(
    request: crate::ssh_tunnel::SshTunnelOpenRequest,
    tunnels: State<'_, crate::ssh_tunnel::SshTunnelRegistry>,
) -> Result<crate::ssh_tunnel::SshTunnelInfo, crate::ssh_tunnel::SshTunnelError> {
    tunnels.open(request)
}

#[tauri::command]
pub fn ssh_tunnel_close(
    id: String,
    tunnels: State<'_, crate::ssh_tunnel::SshTunnelRegistry>,
) -> Result<bool, crate::ssh_tunnel::SshTunnelError> {
    tunnels.close(&id)
}

#[tauri::command]
pub fn ssh_tunnel_list(
    tunnels: State<'_, crate::ssh_tunnel::SshTunnelRegistry>,
) -> Result<Vec<crate::ssh_tunnel::SshTunnelInfo>, crate::ssh_tunnel::SshTunnelError> {
    tunnels.list()
}

/// Start the in-process MCP loopback server and write the endpoint file (#1900).
#[tauri::command]
pub fn mcp_start(
    mcp: State<'_, crate::mcp::McpController>,
) -> Result<crate::mcp::McpStatus, crate::mcp::McpError> {
    mcp.start()
}

#[tauri::command]
pub fn mcp_stop(
    mcp: State<'_, crate::mcp::McpController>,
) -> Result<crate::mcp::McpStatus, crate::mcp::McpError> {
    mcp.stop()
}

#[tauri::command]
pub fn mcp_status(
    mcp: State<'_, crate::mcp::McpController>,
) -> Result<crate::mcp::McpStatus, crate::mcp::McpError> {
    mcp.status()
}

/// Resolve the bundled/session `querya-mcp` shim path (#2011).
#[tauri::command]
pub fn mcp_shim_executable() -> Result<String, crate::mcp::McpError> {
    crate::mcp::paths::mcp_shim_executable().map(|p| p.display().to_string())
}

/// Stop + start the host with a fresh token; clients reconnect on their
/// next start (#2098, Flutter `regenerateToken` parity).
#[tauri::command]
pub fn mcp_regenerate(
    mcp: State<'_, crate::mcp::McpController>,
) -> Result<crate::mcp::McpStatus, crate::mcp::McpError> {
    crate::connection::runtime::block_on(mcp.regenerate_async())
}

/// Persist the GUI's `mcpSharedIds` preference under the headless MCP's
/// `mcp_read_connection_ids` key (#2039) — the headless process reads it
/// on its own startup.
#[tauri::command]
pub fn mcp_set_shared_ids(
    ids: Vec<String>,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), ProfileStoreError> {
    store.set_mcp_shared_ids(&ids)
}

/// The newest MCP tool calls, newest first (#2098).
#[tauri::command]
pub fn mcp_list_activity(
    limit: Option<i64>,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<Vec<crate::profiles::McpActivityEntry>, ProfileStoreError> {
    store.list_mcp_activity(limit.unwrap_or(50))
}

/// Drop the whole MCP activity log (#2098).
#[tauri::command]
pub fn mcp_clear_activity(store: State<'_, Arc<ProfileStore>>) -> Result<(), ProfileStoreError> {
    store.clear_mcp_activity()
}

/// Spawn an extension process and run `system.handshake` (#1903).
/// The extensions catalog: every binary the view may spawn (#2024 policy).
/// Since #2374 the catalog IS the registry scan — every installed
/// extension's manifest `main` executable (install dir first, dev catalog
/// second; an install shadows the catalog copy) — plus the hello-panel
/// sidecar fallback, which keeps the packaged shape working (the dev
/// catalog directory is dev-only) and dev builds whose sidecar lives in
/// `target/`. `QUERYA_HELLO_PANEL_BIN` stays the authoritative override for
/// the sample. Validation keeps the spawn surface the catalog rather than
/// the whole disk.
fn extension_catalog() -> Result<Vec<std::path::PathBuf>, String> {
    let scan = crate::extensions::registry::scan(env!("CARGO_PKG_VERSION"));
    let mut catalog: Vec<std::path::PathBuf> = scan
        .installed
        .iter()
        .map(|e| e.executable.clone())
        .collect();
    match crate::extensions::paths::hello_panel_executable() {
        Ok(path) => catalog.push(path),
        // #2310 M12: a broken QUERYA_HELLO_PANEL_BIN used to swallow its
        // own error into an EMPTY catalog — every spawn then answered the
        // opaque NotInCatalog. The message rides to the UI when the env
        // override is the only source of the sample; a healthy scan entry
        // makes the sidecar's absence non-fatal.
        Err(message) => {
            let env_set = std::env::var_os(crate::extensions::paths::HELLO_ENV).is_some();
            if env_set || catalog.is_empty() {
                return Err(message);
            }
        }
    }
    // Canonical-path dedup: the tracked catalog ELF and the sidecar can be
    // the same file in dev builds. Membership canonicalizes anyway — the
    // dedup keeps the list honest, not the gate correct.
    let mut seen: Vec<std::path::PathBuf> = Vec::new();
    catalog.retain(|p| {
        let canon = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        if seen.contains(&canon) {
            false
        } else {
            seen.push(canon);
            true
        }
    });
    Ok(catalog)
}

/// Canonical-path membership: a symlink to a catalog binary is the same
/// binary; unresolvable (not-yet-existing) paths compare as-is.
fn executable_in_catalog(path: &std::path::Path, catalog: &[std::path::PathBuf]) -> bool {
    let canon = |p: &std::path::Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let target = canon(path);
    catalog.iter().any(|allowed| canon(allowed) == target)
}

#[tauri::command]
pub async fn ext_host_start(
    host: State<'_, std::sync::Arc<crate::extensions::ExtensionHost>>,
    session_id: String,
    executable: String,
    args: Option<Vec<String>>,
    handshake_params: Option<serde_json::Value>,
) -> Result<crate::extensions::ExtensionSessionInfo, crate::extensions::ExtHostError> {
    let path = std::path::PathBuf::from(executable);
    let catalog = match extension_catalog() {
        Ok(catalog) => catalog,
        Err(message) => return Err(crate::extensions::ExtHostError::Catalog { message }),
    };
    if !executable_in_catalog(&path, &catalog) {
        return Err(crate::extensions::ExtHostError::NotInCatalog {
            executable: path.display().to_string(),
        });
    }
    host.start(
        session_id,
        path,
        args.unwrap_or_default(),
        handshake_params.unwrap_or(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn ext_host_call(
    host: State<'_, std::sync::Arc<crate::extensions::ExtensionHost>>,
    session_id: String,
    method: String,
    params: Option<serde_json::Value>,
) -> Result<serde_json::Value, crate::extensions::ExtHostError> {
    host.call(&session_id, &method, params).await
}

/// Recent stderr lines from an extension child (#2023's ring buffer,
/// exposed to the UI by #2301) — bounded diagnostics, oldest first.
#[tauri::command]
pub async fn ext_host_stderr_tail(
    host: State<'_, std::sync::Arc<crate::extensions::ExtensionHost>>,
    session_id: String,
) -> Result<Vec<String>, String> {
    Ok(host.stderr_tail(&session_id).await)
}

#[tauri::command]
pub async fn ext_host_stop(
    host: State<'_, std::sync::Arc<crate::extensions::ExtensionHost>>,
    session_id: String,
) -> Result<crate::extensions::ExtensionStopOutcome, crate::extensions::ExtHostError> {
    host.stop(&session_id).await
}

/// Resolve the sample hello-panel extension executable (#1905).
#[tauri::command]
pub fn ext_hello_panel_executable() -> Result<String, String> {
    crate::extensions::hello_panel_executable().map(|p| p.display().to_string())
}

/// Resolve one extension's executable by manifest id (#2374): the registry
/// scan first (install shadows catalog — the scan's own rule), then the
/// sidecar convention for the packaged shape, where the dev catalog does
/// not exist and the binary rides beside the app. The UI mounts panels for
/// ANY extension this resolves — no per-extension command per surface.
#[tauri::command]
pub fn ext_extension_executable(id: String) -> Result<String, String> {
    let scan = crate::extensions::registry::scan(env!("CARGO_PKG_VERSION"));
    if let Some(ext) = scan.installed.iter().find(|e| e.id == id) {
        // #2376 review: the placeholder executable of a mainless theme is
        // not a spawn surface — the gate is explicit, not a type check.
        if !ext.spawns {
            return Err(format!(
                "extension {id} ships no executable — it is not a spawn surface"
            ));
        }
        return Ok(ext.executable.display().to_string());
    }
    crate::extensions::paths::sidecar_for_extension(&id)
        .map(|p| p.display().to_string())
        .map_err(|message| format!("extension {id}: {message}"))
}

/// One palette command contribution (#2379) — the sync surface: the
/// scan's commands filtered by the palette prefix rule (#2376's
/// `allowed_extension_command_id`), carrying the manifest's
/// title/category/aliases and the owning extension's id/name. The
/// flutter `ExtensionCommandSync` parity: category falls back to the
/// extension name (the manifest's `category ?? manifest.name`), and the
/// CORE registry owns collisions — the merge rule lives in the TS layer
/// (the core commands are the core's own).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaletteCommandEntry {
    pub extension_id: String,
    pub extension_name: String,
    pub command_id: String,
    pub title: String,
    pub category: String,
    pub aliases: Vec<String>,
}

/// The palette contributions of every discovered extension (#2379) —
/// the sync source. The scan's order (install → catalog, install
/// shadowing catalog) IS the entry order; the TS merge resolves
/// extension-vs-extension collisions last-wins, flutter registry parity.
#[tauri::command]
pub fn ext_palette_commands() -> Vec<PaletteCommandEntry> {
    let scan = crate::extensions::registry::scan(env!("CARGO_PKG_VERSION"));
    let mut out = Vec::new();
    for ext in &scan.installed {
        let name = ext.name.clone().unwrap_or_else(|| ext.id.clone());
        for command in &ext.commands {
            // The prefix rule gates the PALETTE (#2376): the parse keeps
            // every command, the sync filters.
            if !crate::extensions::manifest::allowed_extension_command_id(&command.id) {
                continue;
            }
            out.push(PaletteCommandEntry {
                extension_id: ext.id.clone(),
                extension_name: name.clone(),
                command_id: command.id.clone(),
                title: command.title.clone().unwrap_or_else(|| command.id.clone()),
                category: command.category.clone().unwrap_or_else(|| name.clone()),
                aliases: command.aliases.clone(),
            });
        }
    }
    out
}

/// The live driver sessions of one extension (#2379) — the target
/// resolution surface. The flutter mapping lives in the app layer
/// (resolveExtensionCommandTarget): none → the connect hint; the
/// SELECTED connection among them → ready on it; exactly one → ready on
/// it; several without the selection → the ambiguous picker (#892).
#[tauri::command]
pub async fn ext_command_targets(
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    extension_id: String,
) -> Result<Vec<crate::extensions::DriverSession>, String> {
    Ok(drivers
        .sessions()
        .into_iter()
        .filter(|s| s.extension_id == extension_id)
        .collect())
}

/// Execute one palette command on the chosen connection's driver
/// session (#2379) — the flutter `_executeOn` parity: `commands.execute`
/// with the command id and the connection id.
///
/// The SINK enforces the gates the sync surface applied (#2379 review):
/// the `ext.` prefix rule (#2376) and the owning extension's identity —
/// a connection owned by another extension does not run the command.
#[tauri::command]
pub async fn ext_command_execute(
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    connection_id: String,
    extension_id: String,
    command_id: String,
) -> Result<serde_json::Value, String> {
    if !crate::extensions::manifest::allowed_extension_command_id(&command_id) {
        return Err(format!(
            "command {command_id:?} lacks the ext. prefix — the palette gate"
        ));
    }
    let session = drivers
        .sessions()
        .into_iter()
        .find(|s| s.connection_id == connection_id)
        .ok_or_else(|| format!("no live driver session for connection {connection_id:?}"))?;
    if session.extension_id != extension_id {
        return Err(format!(
            "connection {connection_id:?} is owned by {} — not {extension_id}",
            session.extension_id
        ));
    }
    drivers
        .execute_command(&connection_id, &command_id, None, None)
        .await
}

/// #2375: the two inputs every driver-session command needs — the saved
/// profile and the keyring password.
fn driver_inputs(
    store: &ProfileStore,
    secrets: &SharedSecretStore,
    connection_id: &str,
) -> Result<(ConnectionProfile, Option<String>), String> {
    let profile = store
        .get(connection_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("unknown connection: {connection_id}"))?;
    let password = secrets
        .get_password(connection_id)
        .map_err(|e| e.to_string())?;
    Ok((profile, password))
}

/// Start (or reuse) the driver session of a connection — the Flutter
/// `ensureConnected` parity: spawn → injectCredentials → db.connect.
#[tauri::command]
pub async fn ext_driver_start(
    store: State<'_, Arc<ProfileStore>>,
    secrets: State<'_, SharedSecretStore>,
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    connection_id: String,
) -> Result<crate::extensions::DriverSession, String> {
    let (profile, password) = driver_inputs(&store, &secrets, &connection_id)?;
    drivers
        .ensure_connected(&profile, password.as_deref())
        .await
}

/// The ephemeral `testConnection` parity — spawn, connect, read
/// `serverVersion`, tear down. The connection's own state is untouched.
#[tauri::command]
pub async fn ext_driver_test(
    store: State<'_, Arc<ProfileStore>>,
    secrets: State<'_, SharedSecretStore>,
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    connection_id: String,
) -> Result<Option<String>, String> {
    let (profile, password) = driver_inputs(&store, &secrets, &connection_id)?;
    drivers.test_connection(&profile, password.as_deref()).await
}

/// One wire method on the connection's session — the escape hatch for
/// methods the manager does not model (tester probes, an extension's own
/// commands). The 16-method profile rides the typed manager methods.
#[tauri::command]
pub async fn ext_driver_call(
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    connection_id: String,
    method: String,
    params: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    drivers
        .call(
            &connection_id,
            &method,
            params.unwrap_or_else(|| serde_json::json!({})),
        )
        .await
}

/// Stop the connection's driver session — db.disconnect, then shutdown.
#[tauri::command]
pub async fn ext_driver_stop(
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    registry: State<'_, std::sync::Arc<ConnectionRegistry>>,
    connection_id: String,
) -> Result<(), String> {
    drivers.disconnect(&connection_id).await?;
    // #2396: the tree cache belongs to the registry, but a driver
    // connection has no registry session — disconnect() cannot evict its
    // tree inline, so the stop path evicts it here (the lazy
    // dead-session eviction stays the backstop for a session that dies
    // without a stop command).
    registry.evict_object_tree(&ConnectionId::from(connection_id));
    Ok(())
}

/// The UI's view of one connection's driver state.
#[tauri::command]
pub async fn ext_driver_status(
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    connection_id: String,
) -> Result<crate::extensions::DriverStatus, String> {
    Ok(drivers.status(&connection_id))
}

/// #2403: the RECOMMENDED-methods bridge — `db.getCapabilities` for the
/// TS layer's detail-panel fallbacks. The generic `ext_driver_call` does
/// not cover these: the wire `connectionId` (the FNV hash of the profile
/// id) is built Rust-side, so an untyped caller cannot shape the params.
#[tauri::command]
pub async fn ext_driver_capabilities(
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    connection_id: String,
) -> Result<serde_json::Value, String> {
    drivers.get_capabilities(&connection_id).await
}

/// #2403: `db.getServerStats` bridge — same typed-entry rationale.
#[tauri::command]
pub async fn ext_driver_server_stats(
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    connection_id: String,
) -> Result<serde_json::Value, String> {
    drivers.get_server_stats(&connection_id).await
}

/// #2403: `db.getObjectMetadata` bridge — the node id/type pass through
/// as the driver reports them (the shape is driver-defined).
#[tauri::command]
pub async fn ext_driver_object_metadata(
    drivers: State<'_, std::sync::Arc<crate::extensions::DriverSessionManager>>,
    connection_id: String,
    node_id: String,
    node_type: String,
) -> Result<serde_json::Value, String> {
    drivers
        .get_object_metadata(&connection_id, &node_id, &node_type)
        .await
}

/// The installed-extension catalog (#2317): manifest.json IS the
/// identity source, every drop carries its reason (M5) — the UI lists
/// this instead of extensions mysteriously not being there.
#[tauri::command]
pub async fn ext_registry_scan() -> Result<crate::extensions::RegistryScan, String> {
    Ok(crate::extensions::registry::scan(env!("CARGO_PKG_VERSION")))
}

/// The install directory (#2318) — the same resolution the registry scan
/// uses, so install and discovery never disagree about a location.
fn extensions_root() -> Result<std::path::PathBuf, String> {
    crate::extensions::registry::install_directory()
        .ok_or_else(|| "no extensions directory (HOME and USERPROFILE are unset)".to_owned())
}

/// Store one connection's password in the keyring (#2395): the
/// driver-dialog flow upserts the profile through `profiles_upsert` (which
/// carries no secret) and saves the password separately — the same
/// keyring slot the connect commands use.
#[tauri::command]
pub fn profiles_set_password(
    id: String,
    password: String,
    secrets: State<'_, SharedSecretStore>,
    store: State<'_, Arc<ProfileStore>>,
) -> Result<(), String> {
    store
        .get(&id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("unknown connection: {id}"))?;
    secrets
        .set_password(&id, &password)
        .map_err(|e| e.to_string())
}

/// The install directory (#2377) — created on first reveal, so the
/// "Open extensions folder" button works on a fresh install too. The
/// same resolution the registry scan uses: install and discovery never
/// disagree about a location.
#[tauri::command]
pub fn ext_extensions_dir() -> Result<String, String> {
    let root = extensions_root()?;
    std::fs::create_dir_all(&root).map_err(|e| format!("{}: {e}", root.display()))?;
    Ok(root.display().to_string())
}

/// #2099: the palette's Save Export File — plugin-dialog hands the path,
/// this is the file write.
#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), String> {
    std::fs::write(&path, contents).map_err(|e| format!("{path}: {e}"))
}

/// #2094: the binary twin — the ERD PNG/PDF exports hand canvas bytes
/// over the same save-dialog + write wire.
#[tauri::command]
pub fn write_bytes_file(path: String, contents: Vec<u8>) -> Result<(), String> {
    std::fs::write(&path, contents).map_err(|e| format!("{path}: {e}"))
}

/// Stop every live session of one extension before its directory swaps
/// (#891 parity: a running child holds the executable open and the swap
/// would fail on Windows' mandatory lock).
async fn stop_sessions_for(host: &crate::extensions::ExtensionHost, id: &str) {
    for session in host.list().await {
        if session.extension_id == id {
            let _ = host.stop(&session.session_id).await;
        }
    }
}

/// The progress event payload (#2318; the UI-EXT-4 flow listens on
/// "ext-install-progress").
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallProgress {
    phase: String,
    percent: f64,
}

fn emit_progress(app: &tauri::AppHandle, phase: &str, percent: f64) {
    use tauri::Emitter;
    let _ = app.emit(
        "ext-install-progress",
        InstallProgress {
            phase: phase.to_owned(),
            percent,
        },
    );
}

/// Install one local archive (.zip/.qext) — sha256 fail-closed when the
/// caller knows it (#2318).
#[tauri::command]
pub async fn ext_install_archive(
    app: tauri::AppHandle,
    host: State<'_, std::sync::Arc<crate::extensions::ExtensionHost>>,
    path: String,
    expected_sha256: Option<String>,
) -> Result<crate::extensions::InstalledExtension, String> {
    let root = extensions_root()?;
    let archive = std::path::PathBuf::from(&path);
    // Peek the id FIRST so live sessions stop before the swap (#891).
    let manifest = crate::extensions::installer::peek_manifest(&archive)?;
    stop_sessions_for(&host, manifest.id.as_str()).await;
    let app_handle = app.clone();
    crate::extensions::installer::install_archive(
        &archive,
        expected_sha256.as_deref(),
        &root,
        env!("CARGO_PKG_VERSION"),
        Some(&move |phase, percent| emit_progress(&app_handle, phase, percent)),
    )
}

/// Install from the marketplace index: fetch, find the platform build,
/// download (one retry, M8), verify, extract, register (#2318).
#[tauri::command]
pub async fn ext_install_marketplace(
    app: tauri::AppHandle,
    host: State<'_, std::sync::Arc<crate::extensions::ExtensionHost>>,
    id: String,
    index_url: Option<String>,
) -> Result<crate::extensions::InstalledExtension, String> {
    let root = extensions_root()?;
    let client = reqwest::Client::new();
    let url =
        index_url.unwrap_or_else(|| crate::extensions::marketplace::DEFAULT_INDEX_URL.to_owned());
    stop_sessions_for(&host, id.as_str()).await;
    let app_handle = app.clone();
    crate::extensions::marketplace::install_from_marketplace(
        &client,
        &id,
        &url,
        &root,
        env!("CARGO_PKG_VERSION"),
        Some(&move |phase, percent| emit_progress(&app_handle, phase, percent)),
    )
    .await
}

/// The marketplace catalog for the UI (#2319): every non-yanked entry
/// with a platform build for this machine. A network or parse failure is
/// an error — the UI shows it instead of an empty catalog (M3/M4).
#[tauri::command]
pub async fn ext_marketplace_list(
    index_url: Option<String>,
) -> Result<crate::extensions::marketplace::MarketplaceIndexListing, String> {
    use crate::extensions::marketplace::{
        fetch_index, last_good_index, parse_index_with_stats, platform_key, MarketplaceIndexListing,
    };
    let client = reqwest::Client::new();
    let url =
        index_url.unwrap_or_else(|| crate::extensions::marketplace::DEFAULT_INDEX_URL.to_owned());
    // #2378: the index hop retries with the archive download, and a
    // failed refresh falls back to the LAST-GOOD index with the stale
    // marker instead of emptying the tab.
    let (doc, stale) = match fetch_index(&client, &url).await {
        Ok(doc) => (doc, false),
        Err(fetch_err) => match last_good_index() {
            Some(cached) => (cached, true),
            None => return Err(fetch_err),
        },
    };
    let (entries, stats) = parse_index_with_stats(&doc, platform_key());
    Ok(MarketplaceIndexListing {
        entries,
        stats,
        stale,
    })
}

/// Remove one installed extension: the directory and its manifest go
/// together (#2318). A missing directory is not an error.
#[tauri::command]
pub async fn ext_uninstall(
    host: State<'_, std::sync::Arc<crate::extensions::ExtensionHost>>,
    id: String,
) -> Result<(), String> {
    let root = extensions_root()?;
    // The id round-trips VERBATIM — install_dir_for normalises it in the
    // one place a path is derived (#2318 review): trimming here too
    // would let `install` and `uninstall` disagree about identity.
    stop_sessions_for(&host, &id).await;
    crate::extensions::installer::uninstall(&root, &id)
}

// ── Themes (#2387) ────────────────────────────────────────────────
// The Rust surface behind the PreferencesDialog theme actions: the scan
// gate (drops WITH reasons), the read (the #2386 include-chain and the
// theme builder ride on it), the copy import and the HTTPS install.

/// The themes root — the SAME resolution the scan uses (the extensions
/// registry's shape: `QUERYA_THEMES_DIR` → `~/.querya/themes`), so
/// import and discovery never disagree about a location.
fn themes_root() -> Result<std::path::PathBuf, String> {
    crate::themes::registry::themes_directory()
        .ok_or_else(|| "no themes directory (HOME and USERPROFILE are unset)".to_owned())
}

/// The theme catalog (#2387): every `.json`/`.jsonc` theme under the
/// themes directory, broken files skipped PER ENTRY with their reason
/// (M5 culture). A missing directory is the first run — an empty scan,
/// not an error.
#[tauri::command]
pub fn themes_list() -> crate::themes::registry::ThemeScan {
    crate::themes::registry::themes_directory()
        .map(|root| crate::themes::registry::scan_directory(&root))
        .unwrap_or_default()
}

/// Read one theme file's raw content — the TS parser (#2383) and the
/// include-chain resolution (#2386) ride on it. A missing file is an
/// error the caller turns into a per-entry skip reason, never a crash.
#[tauri::command]
pub fn themes_read(path: String) -> Result<String, String> {
    crate::themes::registry::read_theme_file(&path)
}

/// Import one picked theme file into the themes directory (#2387): the
/// scan gate + slug naming + content-hash dedupe + id-collision suffixes
/// (the `importThemeFile` contract).
#[tauri::command]
pub fn themes_copy(path: String) -> Result<crate::themes::registry::ThemeEntry, String> {
    let source = std::path::PathBuf::from(&path);
    let file_name = source
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());
    crate::themes::import::import_theme_file(&source, file_name.as_deref())
}

/// Install a theme from a remote URL (#2387): HTTPS policy, required
/// SHA-256 (argument or `?sha256=`), one-retry download, fail-closed
/// verify, then the SAME import as the picker. The progress rides the
/// "themes-install-progress" event (the ext-install-progress shape).
#[tauri::command]
pub async fn themes_install_url(
    app: tauri::AppHandle,
    url: String,
    sha256: Option<String>,
) -> Result<crate::themes::registry::ThemeEntry, String> {
    let root = themes_root()?;
    std::fs::create_dir_all(&root).map_err(|e| format!("{}: {e}", root.display()))?;
    let app_handle = app.clone();
    crate::themes::remote::install_from_url(
        &url,
        sha256.as_deref(),
        &root,
        Some(&move |phase, percent| emit_themes_progress(&app_handle, phase, percent)),
    )
    .await
}

/// The themes directory (#2387 done-when: the open-folder button) —
/// created on first reveal, so the button works on a fresh install too.
#[tauri::command]
pub fn themes_dir() -> Result<String, String> {
    let root = themes_root()?;
    std::fs::create_dir_all(&root).map_err(|e| format!("{}: {e}", root.display()))?;
    Ok(root.display().to_string())
}

fn emit_themes_progress(app: &tauri::AppHandle, phase: &str, percent: f64) {
    use tauri::Emitter;
    let _ = app.emit(
        "themes-install-progress",
        InstallProgress {
            phase: phase.to_owned(),
            percent,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #2412: the keyring merge with clear semantics — the edit-save
    /// must not resurrect a secret the user explicitly removed. Blank
    /// without the clear keeps the saved one (#2103); a typed password
    /// wins over the clear flag (Flutter "it replaces").
    #[test]
    fn merge_password_honors_the_clear_flag() {
        use crate::secrets::MemorySecretStore;
        let secrets = MemorySecretStore::shared();
        secrets.set_password("pg1", "saved").unwrap();

        // Blank + clear → the secret is deleted, and the returned
        // effective password is None (the connect runs keyless).
        let out = merge_password(&secrets, "pg1", None, true).unwrap();
        assert_eq!(out, None);
        assert_eq!(secrets.get_password("pg1").unwrap(), None);

        // Blank WITHOUT the clear → the saved secret is kept (#2103).
        secrets.set_password("pg1", "saved").unwrap();
        let out = merge_password(&secrets, "pg1", None, false).unwrap();
        assert_eq!(out.as_deref(), Some("saved"));
        assert_eq!(
            secrets.get_password("pg1").unwrap().as_deref(),
            Some("saved")
        );

        // A typed password replaces it even with the flag set.
        let out = merge_password(&secrets, "pg1", Some("typed".into()), true).unwrap();
        assert_eq!(out.as_deref(), Some("typed"));
        assert_eq!(
            secrets.get_password("pg1").unwrap().as_deref(),
            Some("typed")
        );

        // Blank + clear on a connection with NO secret is a no-op.
        let out = merge_password(&secrets, "fresh", None, true).unwrap();
        assert_eq!(out, None);
    }

    /// #2108: the SSH secrets' keyring lifecycle — the same slots and
    /// write/clear semantics as the password merge. `persist_bastion`
    /// writes the secret (password or key passphrase) into the
    /// `{id}.bastion` slot on connect and the jump chain into
    /// `{id}.bastion.jumps` (#2102); a form that loses its secret or its
    /// chain clears those slots instead of leaving stale entries; a `None`
    /// form writes nothing (the tri-state keeps the persisted form).
    #[test]
    fn persist_bastion_keyring_lifecycle() {
        use crate::secrets::{bastion_account, bastion_jumps_account, MemorySecretStore};
        let secrets = MemorySecretStore::shared();
        let mut profile =
            ConnectionProfile::new_postgres("prod", "db.example.com", 5432, "app", "u");
        profile.ssh_enabled = true;
        let slot = bastion_account(&profile.id);
        let jumps_slot = bastion_jumps_account(&profile.id);

        let form = SshBastionForm {
            host: "bastion.example.com".into(),
            port: 22,
            username: "jump".into(),
            auth_type: "privateKey".into(),
            key_path: Some("/keys/jump".into()),
            secret: Some("key-passphrase".into()),
            jump_hosts: vec![SshJumpPayload {
                host: "hop".into(),
                port: 22,
                username: "u".into(),
                key_path: None,
                secret: Some("hop-secret".into()),
            }],
        };
        persist_bastion(&mut profile, Some(&form), &secrets).unwrap();
        assert_eq!(
            secrets.get_password(&slot).unwrap().as_deref(),
            Some("key-passphrase")
        );
        let jumps = secrets.get_password(&jumps_slot).unwrap().expect("jumps");
        assert!(jumps.contains("hop-secret"));
        // The non-secret half landed on the profile.
        assert_eq!(profile.bastion_host.as_deref(), Some("bastion.example.com"));
        assert_eq!(profile.bastion_key_path.as_deref(), Some("/keys/jump"));

        // A form switch to agent auth (no secret) and an empty chain clear
        // both slots — no stale secret of the wrong kind survives.
        let cleared = SshBastionForm {
            secret: None,
            jump_hosts: vec![],
            ..form.clone()
        };
        persist_bastion(&mut profile, Some(&cleared), &secrets).unwrap();
        assert_eq!(secrets.get_password(&slot).unwrap(), None);
        assert_eq!(secrets.get_password(&jumps_slot).unwrap(), None);

        // `None` keeps the persisted form — nothing is written or deleted.
        persist_bastion(&mut profile, None, &secrets).unwrap();
        assert_eq!(profile.bastion_host.as_deref(), Some("bastion.example.com"));
    }

    /// #2418 security review: the keep branch (URI absent) refreshes the
    /// persisted URI's userinfo password to the effective one — a
    /// re-auth's keyring change must not leave the stale secret in the
    /// column. A blank raw still clears; a userinfo-free URI stays typed.
    #[test]
    fn apply_connection_string_refreshes_a_stale_password() {
        let mut p = ConnectionProfile::new_mongo("m", "h", 27017, "db", None);
        p.connection_string = Some("mongodb://bob:old@h:27017/db?replicaSet=rs0".into());
        apply_connection_string(&mut p, None, Some("new"), false);
        assert_eq!(
            p.connection_string.as_deref(),
            Some("mongodb://bob:new@h:27017/db?replicaSet=rs0")
        );
        // No effective password → the URI is untouched.
        apply_connection_string(&mut p, None, None, false);
        assert_eq!(
            p.connection_string.as_deref(),
            Some("mongodb://bob:new@h:27017/db?replicaSet=rs0")
        );
        // A userinfo-free URI stays as typed.
        p.connection_string = Some("mongodb://h:27017/db".into());
        apply_connection_string(&mut p, None, Some("new"), false);
        assert_eq!(p.connection_string.as_deref(), Some("mongodb://h:27017/db"));
        // #2418 review round 2: the Redis-style password-only userinfo
        // (`:old@`) refreshes too — and a user-bearing URI without a
        // password gains the effective one.
        p.connection_string = Some("redis://:old@h:6379/0".into());
        apply_connection_string(&mut p, None, Some("new"), false);
        assert_eq!(
            p.connection_string.as_deref(),
            Some("redis://:new@h:6379/0")
        );
        p.connection_string = Some("mongodb://bob@h:27017/db".into());
        apply_connection_string(&mut p, None, Some("pw"), false);
        assert_eq!(
            p.connection_string.as_deref(),
            Some("mongodb://bob:pw@h:27017/db")
        );
        // An explicit blank still clears (host-mode edit).
        apply_connection_string(&mut p, Some("  ".into()), None, false);
        assert_eq!(p.connection_string, None);
    }

    /// #2412: the clear flag on the keep branch — a deleted keyring
    /// secret must not survive in the persisted URI's userinfo.
    #[test]
    fn apply_connection_string_strips_the_uri_password_on_clear() {
        let mut p = ConnectionProfile::new_mongo("m", "h", 27017, "db", None);
        p.connection_string = Some("mongodb://bob:old@h:27017/db?replicaSet=rs0".into());
        // Clear with no effective password → the secret leaves the URI,
        // the user and query parameters stay.
        apply_connection_string(&mut p, None, None, true);
        assert_eq!(
            p.connection_string.as_deref(),
            Some("mongodb://bob@h:27017/db?replicaSet=rs0")
        );
        // Without the clear flag the URI is untouched (keep semantics).
        let mut q = ConnectionProfile::new_mongo("m", "h", 27017, "db", None);
        q.connection_string = Some("mongodb://bob:old@h:27017/db".into());
        apply_connection_string(&mut q, None, None, false);
        assert_eq!(
            q.connection_string.as_deref(),
            Some("mongodb://bob:old@h:27017/db")
        );
    }

    /// #2101: Test Connection — the sqlite round trip opens, probes and
    /// tears down: a good file succeeds with a latency, a bad path fails
    /// with the driver's text, and neither leaves a session behind.
    #[test]
    fn db_test_connection_sqlite_round_trip() {
        let registry = ConnectionRegistry::new();
        let dir = unique_temp_dir("querya-test-conn");
        let good = run_connection_test(
            ConnectionConfig::Sqlite {
                path: dir.join("test.db").to_string_lossy().into_owned(),
                id: None,
                read_only: false,
            },
            &registry,
        );
        assert!(good.ok, "expected success, got {:?}", good.error);
        let bad = run_connection_test(
            ConnectionConfig::Sqlite {
                path: dir
                    .join("missing")
                    .join("nope.db")
                    .to_string_lossy()
                    .into_owned(),
                id: None,
                read_only: false,
            },
            &registry,
        );
        assert!(!bad.ok);
        assert!(bad.error.is_some());
        // The registry holds neither session — the tear-down runs on both
        // paths, and the probe never touches the saved profiles.
        assert!(registry.list_sessions().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2454: Test Connection spun on «Testing…» forever for PG/MySQL/Mongo
    /// — the async command body runs on a tauri worker whose ENTERED
    /// runtime context panicked the plain `block_on` inside `open_postgres`
    /// (#2267 pattern), and the panic killed the task before the invoke
    /// promise settled. `run_connection_test` must survive ANY entered
    /// context: the handed-off connect runs on the querya runtime, and a
    /// dead port fails fast as a driver error instead of hanging.
    #[tokio::test]
    async fn db_test_connection_postgres_survives_an_entered_context() {
        let registry = ConnectionRegistry::new();
        let outcome = run_connection_test(
            ConnectionConfig::Postgres {
                host: "127.0.0.1".into(),
                port: 1, // nothing listens — connection refused, no server needed
                database: "querya".into(),
                user: "querya".into(),
                password: None,
                id: None,
                ssl_mode: None,
            },
            &registry,
        );
        assert!(!outcome.ok);
        assert!(outcome.error.is_some());
        assert!(registry.list_sessions().unwrap().is_empty());
    }

    /// #2103: the edit-mode Test Connection — a blank password + the row
    /// id resolve the keyring secret before the probe, and the id drops so
    /// the probe session stays ephemeral (#2281 R7). A typed password wins
    /// untouched, and a create-mode config (no id) is a no-op.
    #[test]
    fn apply_saved_test_secret_resolves_the_keyring_slot() {
        use crate::secrets::MemorySecretStore;
        let secrets = MemorySecretStore::shared();
        secrets.set_password("pg1", "saved").unwrap();

        let mut edit = ConnectionConfig::Postgres {
            host: "db.example.com".into(),
            port: 5432,
            database: "app".into(),
            user: "u".into(),
            password: None,
            id: Some("pg1".into()),
            ssl_mode: None,
        };
        apply_saved_test_secret(&mut edit, &secrets).unwrap();
        match &edit {
            ConnectionConfig::Postgres { password, id, .. } => {
                assert_eq!(password.as_deref(), Some("saved"));
                assert!(id.is_none(), "the probe session stays ephemeral");
            }
            _ => panic!("wrong variant"),
        }

        let mut typed = ConnectionConfig::Postgres {
            host: "db.example.com".into(),
            port: 5432,
            database: "app".into(),
            user: "u".into(),
            password: Some("typed".into()),
            id: Some("pg1".into()),
            ssl_mode: None,
        };
        apply_saved_test_secret(&mut typed, &secrets).unwrap();
        match &typed {
            ConnectionConfig::Postgres { password, id, .. } => {
                assert_eq!(password.as_deref(), Some("typed"));
                assert!(id.is_none());
            }
            _ => panic!("wrong variant"),
        }

        let mut fresh = ConnectionConfig::Postgres {
            host: "db.example.com".into(),
            port: 5432,
            database: "app".into(),
            user: "u".into(),
            password: None,
            id: None,
            ssl_mode: None,
        };
        apply_saved_test_secret(&mut fresh, &secrets).unwrap();
        match &fresh {
            ConnectionConfig::Postgres { password, .. } => {
                assert_eq!(password, &None);
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn catalog_membership_rejects_foreign_paths() {
        let allowed = std::path::PathBuf::from("/opt/querya/querya-ext-hello-panel");
        let catalog = [allowed.clone()];
        assert!(executable_in_catalog(&allowed, &catalog));
        assert!(!executable_in_catalog(
            &std::path::PathBuf::from("/bin/sh"),
            &catalog
        ));
        // An empty catalog rejects everything.
        assert!(!executable_in_catalog(&allowed, &[]));
    }

    #[cfg(unix)]
    #[test]
    fn catalog_membership_follows_symlinks() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!(
            "querya-catalog-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let real = dir.join("real-ext");
        std::fs::write(&real, b"#!/bin/sh\n").unwrap();
        let link = dir.join("link-ext");
        symlink(&real, &link).unwrap();
        // The symlink to a catalog binary IS the catalog binary.
        assert!(executable_in_catalog(&link, std::slice::from_ref(&real)));
        let _ = std::fs::remove_file(&link);
        let _ = std::fs::remove_file(&real);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn catalog_membership_normalizes_relative_paths() {
        // `dir/../ext` and `ext` canonicalize to the same file.
        let dir = std::env::temp_dir().join(format!(
            "querya-catalog-rel-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let real = dir.join("ext");
        std::fs::write(&real, b"#!/bin/sh\n").unwrap();
        // `sub/../ext` canonicalizes to `ext` — canonicalize needs the path
        // to exist, so `sub` gets created for the walk.
        let sub = dir.join("sub");
        std::fs::create_dir(&sub).unwrap();
        let roundabout = sub.join("..").join("ext");
        assert!(executable_in_catalog(
            &roundabout,
            std::slice::from_ref(&real)
        ));
        let _ = std::fs::remove_file(&real);
        let _ = std::fs::remove_dir(&sub);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// #2374: the catalog IS the registry scan — an installed extension's
    /// manifest `main` joins the spawn surface, and the sample keeps its
    /// sidecar/catalog fallback.
    #[test]
    fn catalog_includes_installed_extensions() {
        let dir = unique_temp_dir("querya-catalog-installed");
        let ext = dir.join("probe");
        std::fs::create_dir_all(&ext).unwrap();
        std::fs::write(
            ext.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"querya.probe","name":"Probe","version":"1.0.0","main":"querya-ext-probe","engines":{"querya_desktop":">=0.1.0"}}"#,
        )
        .unwrap();
        std::fs::write(ext.join("querya-ext-probe"), b"#!/bin/sh\n").unwrap();

        // The env knob is process-global: no other test in this module
        // reads the install directory, and the restore keeps the leak
        // inside this process.
        std::env::set_var("QUERYA_EXTENSIONS_DIR", &dir);
        let result = extension_catalog();
        std::env::remove_var("QUERYA_EXTENSIONS_DIR");

        let catalog = result.expect("catalog");
        assert!(
            executable_in_catalog(&ext.join("querya-ext-probe"), &catalog),
            "the installed manifest main must join the catalog: {catalog:?}"
        );
        assert!(
            catalog.iter().any(|p| p
                .file_name()
                .map(|n| n.to_string_lossy().contains("hello-panel"))
                .unwrap_or(false)),
            "the hello-panel sample must stay spawnable: {catalog:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2379: the palette surface — every discovered extension's
    /// contributions.commands, filtered by the palette prefix rule, with
    /// the flutter sync's fallbacks: category = the manifest's category
    /// or the extension name, title = the manifest's title or the id.
    #[test]
    fn palette_commands_carry_the_manifest_contracts() {
        let dir = unique_temp_dir("querya-palette");
        // ext a — a prefixed command with its own title/category/aliases.
        let a = dir.join("a");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::write(
            a.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"q.a","name":"Alpha","version":"1.0.0","type":"script","main":"querya-ext-a","contributions":{"commands":[{"id":"ext.a.run","title":"Run A","category":"Alpha Tools","aliases":["ra","run-a"]}]}}"#,
        )
        .unwrap();
        std::fs::write(
            a.join("querya-ext-a"),
            b"#!/bin/sh
",
        )
        .unwrap();
        // ext b — an UNPREFIXED command: the palette gate drops it (#2376).
        let b = dir.join("b");
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(
            b.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"q.b","name":"Beta","version":"1.0.0","type":"script","main":"querya-ext-b","contributions":{"commands":[{"id":"b.run","title":"Run B"}]}}"#,
        )
        .unwrap();
        std::fs::write(
            b.join("querya-ext-b"),
            b"#!/bin/sh
",
        )
        .unwrap();
        // ext c — a command with NO title/category: the sync fallbacks.
        let c = dir.join("c");
        std::fs::create_dir_all(&c).unwrap();
        std::fs::write(
            c.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"q.c","name":"Gamma","version":"1.0.0","type":"script","main":"querya-ext-c","contributions":{"commands":[{"id":"ext.c.run"}]}}"#,
        )
        .unwrap();
        std::fs::write(
            c.join("querya-ext-c"),
            b"#!/bin/sh
",
        )
        .unwrap();

        std::env::set_var("QUERYA_EXTENSIONS_DIR", &dir);
        let all = ext_palette_commands();
        std::env::remove_var("QUERYA_EXTENSIONS_DIR");

        // The dev catalog's hello-panel joins the scan — the assertion
        // scopes to the temp fixtures (the catalog entry is pinned by its
        // own test).
        let entries: Vec<_> = all
            .into_iter()
            .filter(|e| e.extension_id.starts_with("q."))
            .collect();
        // ext b's unprefixed command is gone; a and c survive.
        assert_eq!(entries.len(), 2, "{entries:?}");
        let a_entry = entries.iter().find(|e| e.extension_id == "q.a").expect("a");
        assert_eq!(a_entry.command_id, "ext.a.run");
        assert_eq!(a_entry.title, "Run A");
        assert_eq!(a_entry.category, "Alpha Tools");
        assert_eq!(a_entry.aliases, ["ra", "run-a"]);
        // The sync fallbacks: title = the id, category = the extension name.
        let c_entry = entries.iter().find(|e| e.extension_id == "q.c").expect("c");
        assert_eq!(c_entry.title, "ext.c.run");
        assert_eq!(c_entry.category, "Gamma");
        assert!(c_entry.aliases.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2374 done-when: one live test spawns an INSTALLED extension end to
    /// end — echo through the host's handshake, a ping round-trip and a
    /// clean stop.
    #[tokio::test]
    async fn catalog_gates_a_live_installed_extension() {
        let echo = crate::extensions::paths::sidecar_executable("querya-ext-echo")
            .expect("echo sidecar — tauri-ci builds the package's bins before cargo test");
        let dir = unique_temp_dir("querya-catalog-live");
        let ext = dir.join("echo");
        std::fs::create_dir_all(&ext).unwrap();
        // The containment rule (#2374 review) rejects an absolute `main`,
        // so the sidecar COPIES into the extension tree — the way an
        // install does — and the manifest points at the relative name.
        std::fs::copy(&echo, ext.join("querya-ext-echo")).unwrap();
        let manifest = serde_json::json!({
            "manifestVersion": 1,
            "id": "querya.ext-echo",
            "name": "Echo",
            "version": "1.0.0",
            "main": "querya-ext-echo",
            "engines": { "querya_desktop": ">=0.1.0" },
        });
        std::fs::write(ext.join("manifest.json"), manifest.to_string()).unwrap();

        std::env::set_var("QUERYA_EXTENSIONS_DIR", &dir);
        let catalog = extension_catalog().expect("catalog");
        std::env::remove_var("QUERYA_EXTENSIONS_DIR");
        let spawned = ext.join("querya-ext-echo");
        assert!(executable_in_catalog(&spawned, &catalog));

        let host = std::sync::Arc::new(crate::extensions::ExtensionHost::new());
        host.start(
            "live-echo".to_string(),
            spawned.clone(),
            Vec::new(),
            serde_json::json!({ "pluginId": "querya.ext-echo" }),
        )
        .await
        .expect("the installed echo session starts");
        host.call("live-echo", "system.ping", None)
            .await
            .expect("echo answers system.ping");
        let outcome = host.stop("live-echo").await.expect("echo stops");
        assert!(
            !matches!(outcome, crate::extensions::ExtensionStopOutcome::Killed),
            "a clean extension shuts down on its own: {outcome:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
