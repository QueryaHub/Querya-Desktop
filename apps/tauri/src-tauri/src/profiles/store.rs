//! App-data SQLite for connection metadata — the DB password never lands
//! here (keyring, #1878); the from-URL intake's raw URI does (#2101
//! follow-up): `connection_string` carries it so query parameters like a
//! mongo `replicaSet` survive re-editing, the Flutter `connectionString`
//! parity. Accepted exposure (#2418 security review): the raw URI may
//! carry userinfo, so a secret rides the app-data file — Flutter holds
//! the same raw URI in its (encrypted) secrets store, the keyring slot
//! stays what the drivers consume, and the connect commands' keep branch
//! (`profiles_connect_*` — the sibling `profiles_set_password` /
//! `profiles_upsert` paths do not refresh) puts the effective password
//! back, so a re-auth cannot leave the column stale.

use crate::connection::DriverKind;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const SCHEMA_VERSION: i32 = 8;

/// Persisted connection profile — mirrors Flutter `ConnectionRow` non-secret fields.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConnectionProfile {
    pub id: String,
    /// Driver family — the typed enum; the column keeps the snake_case text.
    pub driver: DriverKind,
    pub name: String,
    /// SQLite file path (absolute).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_name: Option<String>,
    /// SERVERS folder id (frontend string id; not a LocalDb integer).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    /// The connection runs through an SSH bastion (#2029): `host`/`port` then
    /// hold the **remote** target, never the ephemeral local forward.
    #[serde(default)]
    pub ssh_enabled: bool,
    /// Bastion form, non-secret half (#2150): persists across restarts so
    /// `ensureConnected` can reopen the tunnel without user input. The
    /// password or passphrase lives in the keyring under `{id}.bastion`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bastion_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bastion_port: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bastion_username: Option<String>,
    /// `password` | `privateKey` — the form's authType vocabulary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bastion_auth: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bastion_key_path: Option<String>,
    /// Canonical TLS mode persisted per connection (#2020):
    /// `prefer` | `require` | `verify-ca` | `verify-full` | `disable`;
    /// `None` → driver default (prefer).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssl_mode: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    /// SQLite opened read-only (audit C1): persisted per profile.
    #[serde(default)]
    pub read_only: bool,
    pub updated_at: String,
    /// Extension driver (#2375): the manifest id of the contributing
    /// extension — flutter `ConnectionRow.extensionId` parity. `None` on
    /// built-in-driver connections; `driver` then holds the driver id the
    /// manifest contributes (`DriverKind::Extension`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension_id: Option<String>,
    /// The driver's options bag — the JSON text flutter
    /// `ConnectionRow.driverOptions` carries (safeMode, driver-specific
    /// knobs). The driver session lifts `safeMode`/`sslMode` out of it
    /// before `db.connect` (#2375).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_options: Option<String>,
    /// The raw URI the from-URL intake carried (#2101 follow-up to #2406):
    /// the Flutter `ConnectionRow.connectionString` parity. The parse
    /// decomposes the URI into host/port/… columns, but query parameters
    /// outside the mapping (`replicaSet`, `readPreference`,
    /// `application_name`, `connectTimeout`) live only here — persisting
    /// them keeps a `mongodb://…?replicaSet=rs0` URI alive. The upsert
    /// writes it like Flutter's `updateConnection`: a profile without the
    /// URI clears the column (host-mode edit — "do not resurrect a
    /// previous URI"), so every round-tripping caller (the connect
    /// commands' loaded profile, LiveConnection → toProfile) carries it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_string: Option<String>,
}

impl ConnectionProfile {
    pub fn new_sqlite(name: impl Into<String>, path: impl Into<String>) -> Self {
        let now = now_rfc3339();
        Self {
            id: Uuid::new_v4().to_string(),
            driver: DriverKind::Sqlite,
            name: name.into(),
            path: Some(path.into()),
            host: None,
            port: None,
            username: None,
            database_name: None,
            folder_id: None,
            ssh_enabled: false,
            read_only: false,
            extension_id: None,
            driver_options: None,
            connection_string: None,
            bastion_host: None,
            bastion_port: None,
            bastion_username: None,
            bastion_auth: None,
            bastion_key_path: None,
            ssl_mode: None,
            sort_order: 0,
            created_at: now.clone(),
            updated_at: now,
        }
    }

    pub fn new_postgres(
        name: impl Into<String>,
        host: impl Into<String>,
        port: u16,
        database: impl Into<String>,
        user: impl Into<String>,
    ) -> Self {
        let now = now_rfc3339();
        Self {
            id: Uuid::new_v4().to_string(),
            driver: DriverKind::Postgres,
            name: name.into(),
            path: None,
            host: Some(host.into()),
            port: Some(i64::from(port)),
            username: Some(user.into()),
            database_name: Some(database.into()),
            folder_id: None,
            ssh_enabled: false,
            read_only: false,
            extension_id: None,
            driver_options: None,
            connection_string: None,
            bastion_host: None,
            bastion_port: None,
            bastion_username: None,
            bastion_auth: None,
            bastion_key_path: None,
            ssl_mode: None,
            sort_order: 0,
            created_at: now.clone(),
            updated_at: now,
        }
    }

    pub fn new_mysql(
        name: impl Into<String>,
        host: impl Into<String>,
        port: u16,
        database: impl Into<String>,
        user: impl Into<String>,
    ) -> Self {
        let now = now_rfc3339();
        Self {
            id: Uuid::new_v4().to_string(),
            driver: DriverKind::Mysql,
            name: name.into(),
            path: None,
            host: Some(host.into()),
            port: Some(i64::from(port)),
            username: Some(user.into()),
            database_name: Some(database.into()),
            folder_id: None,
            ssh_enabled: false,
            read_only: false,
            extension_id: None,
            driver_options: None,
            connection_string: None,
            bastion_host: None,
            bastion_port: None,
            bastion_username: None,
            bastion_auth: None,
            bastion_key_path: None,
            ssl_mode: None,
            sort_order: 0,
            created_at: now.clone(),
            updated_at: now,
        }
    }

    /// Redis profile — `database_name` stores the logical DB index as a string.
    pub fn new_redis(
        name: impl Into<String>,
        host: impl Into<String>,
        port: u16,
        db: u8,
        username: Option<String>,
    ) -> Self {
        let now = now_rfc3339();
        Self {
            id: Uuid::new_v4().to_string(),
            driver: DriverKind::Redis,
            name: name.into(),
            path: None,
            host: Some(host.into()),
            port: Some(i64::from(port)),
            username,
            database_name: Some(db.to_string()),
            folder_id: None,
            ssh_enabled: false,
            read_only: false,
            extension_id: None,
            driver_options: None,
            connection_string: None,
            bastion_host: None,
            bastion_port: None,
            bastion_username: None,
            bastion_auth: None,
            bastion_key_path: None,
            ssl_mode: None,
            sort_order: 0,
            created_at: now.clone(),
            updated_at: now,
        }
    }

    /// MongoDB profile — `database_name` is the default database.
    pub fn new_mongo(
        name: impl Into<String>,
        host: impl Into<String>,
        port: u16,
        database: impl Into<String>,
        username: Option<String>,
    ) -> Self {
        let now = now_rfc3339();
        Self {
            id: Uuid::new_v4().to_string(),
            driver: DriverKind::Mongo,
            name: name.into(),
            path: None,
            host: Some(host.into()),
            port: Some(i64::from(port)),
            username,
            database_name: Some(database.into()),
            folder_id: None,
            ssh_enabled: false,
            read_only: false,
            extension_id: None,
            driver_options: None,
            connection_string: None,
            bastion_host: None,
            bastion_port: None,
            bastion_username: None,
            bastion_auth: None,
            bastion_key_path: None,
            ssl_mode: None,
            sort_order: 0,
            created_at: now.clone(),
            updated_at: now,
        }
    }

    pub fn touch(&mut self) {
        self.updated_at = now_rfc3339();
    }
}

/// Tagged like ConnectionError — the old manual Serialize flattened every
/// variant to a bare string, so the UI could not branch on codes (#2126).
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProfileStoreError {
    Io { message: String },
    Db { message: String },
    Invalid { message: String },
}

impl std::fmt::Display for ProfileStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io { message } | Self::Db { message } | Self::Invalid { message } => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for ProfileStoreError {}

impl From<rusqlite::Error> for ProfileStoreError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Db {
            message: value.to_string(),
        }
    }
}

impl From<std::io::Error> for ProfileStoreError {
    fn from(value: std::io::Error) -> Self {
        Self::Io {
            message: value.to_string(),
        }
    }
}

/// Rows kept in `mcp_activity` — Flutter `kMcpActivityCap` parity.
pub const K_MCP_ACTIVITY_CAP: i64 = 200;

/// One tool call made by an MCP client (#2098) — Flutter `McpActivityEntry`
/// (local_db_models.dart:48) parity. The connection name is a snapshot,
/// like the audit: a later rename does not rewrite history.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpActivityEntry {
    /// UTC ISO-8601.
    pub recorded_at: String,
    /// The client's `initialize` `clientInfo.name` (`"unknown"` when the
    /// client sent none).
    pub client: String,
    pub tool: String,
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub sql_text: Option<String>,
    pub row_count: Option<i64>,
    pub duration_ms: i64,
    pub error: Option<String>,
    /// The guard rule that refused the call (`read_only`,
    /// `mongo_js_operator`, ...), when one did.
    pub refusal_rule: Option<String>,
}

/// LocalDb-equivalent profile store. Open once; share via Tauri `State`.
pub struct ProfileStore {
    conn: Mutex<Connection>,
    path: PathBuf,
}

impl ProfileStore {
    /// Default on-disk location: `{data_dir}/querya_desktop/querya.db`
    /// (Flutter LocalDb folder name; Tauri-only file until shared migration).
    pub fn default_path() -> PathBuf {
        let base = dirs::data_dir().unwrap_or_else(std::env::temp_dir);
        base.join("querya_desktop").join("querya.db")
    }

    pub fn open_default() -> Result<Self, ProfileStoreError> {
        Self::open(Self::default_path())
    }

    pub fn open(path: impl AsRef<Path>) -> Result<Self, ProfileStoreError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(&path)?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA synchronous = NORMAL;",
        )?;
        migrate(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
            path,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Read one `app_settings` value (the headless MCP hook, #2372). The
    /// table belongs to the fixture seed, not the app's migrations, so a
    /// database without it reads every key as unset instead of erroring.
    pub fn app_setting(&self, key: &str) -> Result<Option<String>, ProfileStoreError> {
        let conn = self.lock()?;
        let has_table: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master
             WHERE type = 'table' AND name = 'app_settings'",
            [],
            |r| r.get(0),
        )?;
        if !has_table {
            return Ok(None);
        }
        conn.query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list(&self) -> Result<Vec<ConnectionProfile>, ProfileStoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, driver, name, path, host, port, username, database_name,
                    folder_id, sort_order, created_at, updated_at, ssh_enabled,
                    bastion_host, bastion_port, bastion_username, bastion_auth, bastion_key_path,
                    ssl_mode, read_only, extension_id, driver_options,
                    connection_string
             FROM connections
             ORDER BY sort_order ASC, name ASC",
        )?;
        let rows = stmt.query_map([], row_to_profile)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get(&self, id: &str) -> Result<Option<ConnectionProfile>, ProfileStoreError> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, driver, name, path, host, port, username, database_name,
                    folder_id, sort_order, created_at, updated_at, ssh_enabled,
                    bastion_host, bastion_port, bastion_username, bastion_auth, bastion_key_path,
                    ssl_mode, read_only, extension_id, driver_options,
                    connection_string
             FROM connections WHERE id = ?1",
            params![id],
            row_to_profile,
        )
        .optional()
        .map_err(Into::into)
    }

    /// Insert or replace. Never writes the password column (the keyring
    /// owns it, #1878); `connection_string` rides the profile and the
    /// write is plain `excluded` — like Flutter's `updateConnection`, a
    /// profile without the URI clears it (host-mode edit), and every
    /// round-tripping caller carries it.
    pub fn upsert(&self, profile: &ConnectionProfile) -> Result<(), ProfileStoreError> {
        if profile.id.trim().is_empty() {
            return Err(ProfileStoreError::Invalid {
                message: "profile id is empty".into(),
            });
        }
        if profile.name.trim().is_empty() {
            return Err(ProfileStoreError::Invalid {
                message: "profile name is empty".into(),
            });
        }
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO connections (
                id, driver, name, path, host, port, username, database_name,
                folder_id, sort_order, created_at, updated_at, ssh_enabled,
                bastion_host, bastion_port, bastion_username, bastion_auth, bastion_key_path,
                ssl_mode, read_only, extension_id, driver_options,
                password, connection_string
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                ?9, ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17, ?18, ?19,
                ?20, ?21, ?22,
                NULL, ?23
             )
             ON CONFLICT(id) DO UPDATE SET
                driver = excluded.driver,
                name = excluded.name,
                path = excluded.path,
                host = excluded.host,
                port = excluded.port,
                username = excluded.username,
                database_name = excluded.database_name,
                folder_id = excluded.folder_id,
                sort_order = excluded.sort_order,
                updated_at = excluded.updated_at,
                ssh_enabled = excluded.ssh_enabled,
                -- COALESCE: folder-move style upserts arrive from a
                -- LiveConnection that carries no bastion fields; without
                -- this they would NULL out the persisted form (#2150 review).
                bastion_host = COALESCE(excluded.bastion_host, connections.bastion_host),
                bastion_port = COALESCE(excluded.bastion_port, connections.bastion_port),
                bastion_username = COALESCE(excluded.bastion_username, connections.bastion_username),
                bastion_auth = COALESCE(excluded.bastion_auth, connections.bastion_auth),
                bastion_key_path = COALESCE(excluded.bastion_key_path, connections.bastion_key_path),
                ssl_mode = excluded.ssl_mode,
                read_only = excluded.read_only,
                extension_id = excluded.extension_id,
                driver_options = excluded.driver_options,
                password = NULL,
                -- Plain excluded, the Flutter `updateConnection` semantics
                -- (#2101 follow-up): a profile without the URI clears the
                -- column (host-mode edit — do not resurrect a previous URI).
                -- The callers that must keep it carry it: the connect
                -- commands' loaded profile and the LiveConnection →
                -- toProfile round trip.
                connection_string = excluded.connection_string",
            params![
                profile.id,
                profile.driver,
                profile.name,
                profile.path,
                profile.host,
                profile.port,
                profile.username,
                profile.database_name,
                profile.folder_id,
                profile.sort_order,
                profile.created_at,
                profile.updated_at,
                profile.ssh_enabled,
                profile.bastion_host,
                profile.bastion_port,
                profile.bastion_username,
                profile.bastion_auth,
                profile.bastion_key_path,
                profile.ssl_mode,
                profile.read_only,
                profile.extension_id,
                profile.driver_options,
                profile.connection_string,
            ],
        )?;
        Ok(())
    }

    pub fn delete(&self, id: &str) -> Result<bool, ProfileStoreError> {
        let conn = self.lock()?;
        let n = conn.execute("DELETE FROM connections WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    /// The stored ER diagram layout JSON for one connection + scope
    /// (database / schema) — Flutter `readErdLayout` parity (#2093). A
    /// database without the `erd_layouts` table (a fresh profile DB that
    /// has not migrated yet) reads as unset instead of erroring, like
    /// `app_setting`.
    pub fn read_erd_layout(
        &self,
        connection_id: &str,
        scope: &str,
    ) -> Result<Option<String>, ProfileStoreError> {
        let conn = self.lock()?;
        let has_table: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master
             WHERE type = 'table' AND name = 'erd_layouts'",
            [],
            |r| r.get(0),
        )?;
        if !has_table {
            return Ok(None);
        }
        conn.query_row(
            "SELECT payload FROM erd_layouts
             WHERE connection_id = ?1 AND scope = ?2",
            params![connection_id, scope],
            |r| r.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    /// Insert or replace one layout payload (the `v1` document the TS side
    /// encodes). `updated_at` is write time — a debug stamp, like
    /// `ConnectionProfile`'s.
    pub fn write_erd_layout(
        &self,
        connection_id: &str,
        scope: &str,
        payload: &str,
    ) -> Result<(), ProfileStoreError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT OR REPLACE INTO erd_layouts
                (connection_id, scope, payload, updated_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![connection_id, scope, payload, now_rfc3339()],
        )?;
        Ok(())
    }

    /// Appends one MCP tool call and keeps the newest [K_MCP_ACTIVITY_CAP]
    /// rows — Flutter `ActivityLogRepository.recordMcpActivity` parity
    /// (#2098).
    pub fn record_mcp_activity(&self, entry: &McpActivityEntry) -> Result<(), ProfileStoreError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO mcp_activity
                (recorded_at, client, tool, connection_id, connection_name,
                 sql_text, row_count, duration_ms, error, refusal_rule)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                entry.recorded_at,
                entry.client,
                entry.tool,
                entry.connection_id,
                entry.connection_name,
                entry.sql_text,
                entry.row_count,
                entry.duration_ms,
                entry.error,
                entry.refusal_rule,
            ],
        )?;
        conn.execute(
            "DELETE FROM mcp_activity WHERE id <= (
                SELECT id FROM mcp_activity ORDER BY id DESC LIMIT 1 OFFSET ?
             )",
            params![K_MCP_ACTIVITY_CAP],
        )?;
        Ok(())
    }

    /// The newest calls, newest first — Flutter `listMcpActivity` parity
    /// (#2098). A database without the table reads as empty.
    pub fn list_mcp_activity(
        &self,
        limit: i64,
    ) -> Result<Vec<McpActivityEntry>, ProfileStoreError> {
        let conn = self.lock()?;
        let has_table: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master
             WHERE type = 'table' AND name = 'mcp_activity'",
            [],
            |r| r.get(0),
        )?;
        if !has_table {
            return Ok(Vec::new());
        }
        let mut stmt = conn.prepare(
            "SELECT recorded_at, client, tool, connection_id, connection_name,
                    sql_text, row_count, duration_ms, error, refusal_rule
             FROM mcp_activity ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], |row| {
                Ok(McpActivityEntry {
                    recorded_at: row.get(0)?,
                    client: row.get(1)?,
                    tool: row.get(2)?,
                    connection_id: row.get(3)?,
                    connection_name: row.get(4)?,
                    sql_text: row.get(5)?,
                    row_count: row.get(6)?,
                    duration_ms: row.get(7)?,
                    error: row.get(8)?,
                    refusal_rule: row.get(9)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Drops the whole log — Flutter `clearMcpActivity` parity (#2098).
    pub fn clear_mcp_activity(&self) -> Result<(), ProfileStoreError> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM mcp_activity", [])?;
        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, ProfileStoreError> {
        self.conn.lock().map_err(|_| ProfileStoreError::Io {
            message: "profile store lock poisoned".into(),
        })
    }
}

fn migrate(conn: &Connection) -> Result<(), ProfileStoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY NOT NULL
         );",
    )?;
    let current: i32 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |r| r.get(0),
    )?;

    if current < 1 {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS connections (
                id TEXT PRIMARY KEY NOT NULL,
                driver TEXT NOT NULL,
                name TEXT NOT NULL,
                path TEXT,
                host TEXT,
                port INTEGER,
                username TEXT,
                database_name TEXT,
                folder_id TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                -- Reserved for schema parity with Flutter; always NULL
                -- (the password rides the keyring, #1878).
                password TEXT,
                -- The raw URI of the from-URL intake (#2101 follow-up to
                -- #2406): Flutter `ConnectionRow.connectionString` parity —
                -- the URI's query parameters (`replicaSet`, `readPreference`)
                -- survive re-editing instead of evaporating into the fields.
                connection_string TEXT,
                -- SSH bastion flag (#2029): host/port hold the remote target.
                ssh_enabled INTEGER NOT NULL DEFAULT 0,
                -- Bastion form persistence (#2150); the secret rides the keyring.
                bastion_host TEXT,
                bastion_port INTEGER,
                bastion_username TEXT,
                bastion_auth TEXT,
                bastion_key_path TEXT,
                -- Read-only SQLite sessions (audit C1); 0 = writable.
                read_only INTEGER NOT NULL DEFAULT 0,
                -- Canonical TLS mode (#2020): the connection::ssl vocabulary.
                ssl_mode TEXT,
                -- Extension driver (#2375): contributing manifest id + the
                -- driver options bag (flutter driverOptions parity).
                extension_id TEXT,
                driver_options TEXT
             );
             CREATE INDEX IF NOT EXISTS idx_connections_sort
             ON connections (sort_order ASC, name ASC);
             -- #2093: the ER diagram layouts (the same DDL as the v7 gate
             -- below — v1 carries every column of a fresh database, the
             -- gates re-create for the pre-v7 ones).
             CREATE TABLE IF NOT EXISTS erd_layouts (
                connection_id TEXT NOT NULL
                  REFERENCES connections(id) ON DELETE CASCADE,
                scope TEXT NOT NULL,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (connection_id, scope)
             );
             -- #2098: the MCP activity log (the same DDL as the v8 gate
             -- below — same fresh-database rule as erd_layouts).
             CREATE TABLE IF NOT EXISTS mcp_activity (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                recorded_at TEXT NOT NULL,
                client TEXT NOT NULL,
                tool TEXT NOT NULL,
                connection_id TEXT,
                connection_name TEXT,
                sql_text TEXT,
                row_count INTEGER,
                duration_ms INTEGER NOT NULL,
                error TEXT,
                refusal_rule TEXT
             );",
        )?;
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![SCHEMA_VERSION],
        )?;
    }

    // Re-read: a fresh database just ran v1 with SCHEMA_VERSION = 2 and
    // already has the column; the ALTER below is for pre-v2 databases only.
    let current: i32 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |r| r.get(0),
    )?;

    if current < 2 {
        // Idempotent: a half-applied migration (column present, version row
        // missing) self-heals instead of failing the ALTER.
        let has_ssh_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('connections')
             WHERE name = 'ssh_enabled'",
            [],
            |r| r.get(0),
        )?;
        if !has_ssh_col {
            conn.execute_batch(
                "ALTER TABLE connections
                 ADD COLUMN ssh_enabled INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![2],
        )?;
    }

    if current < 3 {
        // Idempotent, same self-heal as the v2 ssh_enabled ALTER (#2150):
        // a half-applied migration must not fail the batch.
        // Gate on the LAST column of the batch: a partial application (crash
        // between ALTERs) must re-run the whole batch, not skip it
        // (#2150 review).
        let has_bastion_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('connections')
             WHERE name = 'bastion_key_path'",
            [],
            |r| r.get(0),
        )?;
        if !has_bastion_col {
            conn.execute_batch(
                "ALTER TABLE connections ADD COLUMN bastion_host TEXT;
                 ALTER TABLE connections ADD COLUMN bastion_port INTEGER;
                 ALTER TABLE connections ADD COLUMN bastion_username TEXT;
                 ALTER TABLE connections ADD COLUMN bastion_auth TEXT;
                 ALTER TABLE connections ADD COLUMN bastion_key_path TEXT;",
            )?;
        }
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![3],
        )?;
    }

    if current < 4 {
        // Idempotent, same self-heal as the v2 ssh_enabled ALTER (#2020).
        let has_ssl_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('connections')
             WHERE name = 'ssl_mode'",
            [],
            |r| r.get(0),
        )?;
        if !has_ssl_col {
            conn.execute_batch("ALTER TABLE connections ADD COLUMN ssl_mode TEXT;")?;
        }
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![4],
        )?;
    }

    if current < 5 {
        // Idempotent, same self-heal as the v2 ssh_enabled ALTER (#2020).
        let has_ro_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('connections')
             WHERE name = 'read_only'",
            [],
            |r| r.get(0),
        )?;
        if !has_ro_col {
            conn.execute_batch(
                "ALTER TABLE connections
                 ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![5],
        )?;
    }

    if current < 6 {
        // #2375: extension-driver connections — the contributing manifest
        // id and the driver options bag. Idempotent self-heal, same as
        // the ssl_mode ALTER (#2020).
        let has_ext_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('connections')
             WHERE name = 'extension_id'",
            [],
            |r| r.get(0),
        )?;
        if !has_ext_col {
            conn.execute_batch(
                "ALTER TABLE connections ADD COLUMN extension_id TEXT;
                 ALTER TABLE connections ADD COLUMN driver_options TEXT;",
            )?;
        }
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![6],
        )?;
    }

    if current < 7 {
        // #2093: the ER diagram layouts the user arranged — one JSON payload
        // per connection + scope (database / schema), removed with its
        // connection (Flutter `erd_layouts`, local_db_schema.dart:263).
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS erd_layouts (
                connection_id TEXT NOT NULL
                  REFERENCES connections(id) ON DELETE CASCADE,
                scope TEXT NOT NULL,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (connection_id, scope)
             );",
        )?;
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![7],
        )?;
    }

    if current < 8 {
        // #2098: the MCP tool-call log — Flutter `mcp_activity` DDL
        // (local_db_schema.dart:117) parity; `connection_id` stays TEXT
        // because the Tauri ids are strings. The cap ([K_MCP_ACTIVITY_CAP])
        // is enforced by the writer, like the Flutter repository.
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS mcp_activity (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                recorded_at TEXT NOT NULL,
                client TEXT NOT NULL,
                tool TEXT NOT NULL,
                connection_id TEXT,
                connection_name TEXT,
                sql_text TEXT,
                row_count INTEGER,
                duration_ms INTEGER NOT NULL,
                error TEXT,
                refusal_rule TEXT
             );",
        )?;
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![8],
        )?;
    }
    Ok(())
}

fn row_to_profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<ConnectionProfile> {
    Ok(ConnectionProfile {
        id: row.get(0)?,
        driver: row.get(1)?,
        name: row.get(2)?,
        path: row.get(3)?,
        host: row.get(4)?,
        port: row.get(5)?,
        username: row.get(6)?,
        database_name: row.get(7)?,
        folder_id: row.get(8)?,
        sort_order: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
        ssh_enabled: row.get(12)?,
        bastion_host: row.get(13)?,
        bastion_port: row.get(14)?,
        bastion_username: row.get(15)?,
        bastion_auth: row.get(16)?,
        bastion_key_path: row.get(17)?,
        ssl_mode: row.get(18)?,
        read_only: row.get(19)?,
        extension_id: row.get(20)?,
        driver_options: row.get(21)?,
        connection_string: row.get(22)?,
    })
}

fn now_rfc3339() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Compact UTC stamp is enough for sort/debug; full chrono not required yet.
    format!("{secs}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_store() -> (ProfileStore, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("querya_profiles_test_{nanos}.db"));
        let store = ProfileStore::open(&path).expect("open");
        (store, path)
    }

    #[test]
    fn upsert_list_get_delete_round_trip() {
        let (store, path) = temp_store();
        let mut p = ConnectionProfile::new_sqlite("shop", "/tmp/shop.db");
        p.folder_id = Some("folder-1".into());
        store.upsert(&p).unwrap();

        let listed = store.list().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "shop");
        assert_eq!(listed[0].path.as_deref(), Some("/tmp/shop.db"));
        assert_eq!(listed[0].folder_id.as_deref(), Some("folder-1"));

        let got = store.get(&p.id).unwrap().expect("present");
        assert_eq!(got.id, p.id);

        // Secrets columns must stay NULL even if someone tries to poke the row.
        {
            let conn = Connection::open(&path).unwrap();
            let (pw, cs): (Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT password, connection_string FROM connections WHERE id = ?1",
                    params![p.id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert!(pw.is_none());
            assert!(cs.is_none());
        }

        p.name = "shop-renamed".into();
        p.touch();
        store.upsert(&p).unwrap();
        assert_eq!(store.get(&p.id).unwrap().unwrap().name, "shop-renamed");

        assert!(store.delete(&p.id).unwrap());
        assert!(store.list().unwrap().is_empty());
        assert!(!store.delete(&p.id).unwrap());
        let _ = std::fs::remove_file(&path);
    }

    /// #2101 follow-up: the from-URL raw URI persists whole — query
    /// parameters included — and an upsert without one clears the column
    /// (the Flutter `updateConnection` host-mode-edit semantics).
    #[test]
    fn connection_string_round_trip_and_clear() {
        let (store, path) = temp_store();
        let uri = "mongodb://bob:p%40ss@h:27017/app?replicaSet=rs0&readPreference=secondary";
        let mut p =
            ConnectionProfile::new_mongo("Mongo: h:27017", "h", 27017, "app", Some("bob".into()));
        p.connection_string = Some(uri.into());
        store.upsert(&p).unwrap();

        // The read-back: get and list return the URI whole.
        let got = store.get(&p.id).unwrap().expect("present");
        assert_eq!(got.connection_string.as_deref(), Some(uri));
        assert_eq!(
            store.list().unwrap()[0].connection_string.as_deref(),
            Some(uri)
        );

        // A host-mode save clears: the upsert without the URI must not
        // resurrect it ("do not resurrect a previous URI").
        let mut edited = got.clone();
        edited.connection_string = None;
        edited.name = "renamed".into();
        store.upsert(&edited).unwrap();
        let got2 = store.get(&p.id).unwrap().expect("present");
        assert_eq!(got2.name, "renamed");
        assert_eq!(got2.connection_string, None);

        let _ = std::fs::remove_file(&path);
    }

    /// #2021: a pasted URL keeps no credentials in the persisted host —
    /// the password rides the keyring, the host column stays sanitized.
    #[test]
    fn persisted_url_host_has_no_credentials() {
        use crate::connection::url_sanitize::{strip_userinfo, url_creds};
        let (store, path) = temp_store();
        let pasted = "postgres://bob:s3cret@db.example.com:5432/app";
        let creds = url_creds(pasted).expect("userinfo");
        assert_eq!(creds.1.as_deref(), Some("s3cret"));
        let p = ConnectionProfile::new_postgres(
            "pg-url",
            strip_userinfo(pasted),
            5432,
            "app",
            creds.0.unwrap_or_default(),
        );
        store.upsert(&p).unwrap();

        let got = store.get(&p.id).unwrap().expect("present");
        assert_eq!(
            got.host.as_deref(),
            Some("postgres://db.example.com:5432/app")
        );
        // The whole row must not contain the secret either.
        let conn = Connection::open(&path).unwrap();
        let host: String = conn
            .query_row(
                "SELECT host FROM connections WHERE id = ?1",
                params![p.id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!host.contains("s3cret"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn ssh_enabled_round_trip() {
        let (store, path) = temp_store();
        let mut p = ConnectionProfile::new_postgres("prod", "db.example.com", 5432, "app", "u");
        p.ssh_enabled = true;
        store.upsert(&p).unwrap();

        let got = store.get(&p.id).unwrap().expect("present");
        assert!(got.ssh_enabled);
        assert_eq!(got.host.as_deref(), Some("db.example.com"));
        assert!(store.list().unwrap()[0].ssh_enabled);

        // The ON CONFLICT path keeps the flag — move-to-folder style upserts
        // must not silently wipe it (#2029).
        let mut again = got.clone();
        again.name = "prod-renamed".into();
        store.upsert(&again).unwrap();
        assert!(store.get(&p.id).unwrap().unwrap().ssh_enabled);

        // Default stays false for non-SSH profiles.
        let plain = ConnectionProfile::new_postgres("local", "localhost", 5432, "app", "u");
        store.upsert(&plain).unwrap();
        assert!(!store.get(&plain.id).unwrap().unwrap().ssh_enabled);

        let _ = std::fs::remove_file(&path);
    }

    /// #2150: the bastion form's non-secret half round-trips with the
    /// profile; the secret rides the keyring (tested at command level).
    #[test]
    fn bastion_form_round_trip() {
        let (store, path) = temp_store();
        let mut p = ConnectionProfile::new_postgres("prod", "db.example.com", 5432, "app", "u");
        p.ssh_enabled = true;
        p.bastion_host = Some("bastion.example.com".into());
        p.bastion_port = Some(2222);
        p.bastion_username = Some("jump".into());
        p.bastion_auth = Some("privateKey".into());
        p.bastion_key_path = Some("/keys/jump".into());
        store.upsert(&p).unwrap();

        let got = store.get(&p.id).unwrap().expect("present");
        assert_eq!(got.bastion_host.as_deref(), Some("bastion.example.com"));
        assert_eq!(got.bastion_port, Some(2222));
        assert_eq!(got.bastion_username.as_deref(), Some("jump"));
        assert_eq!(got.bastion_auth.as_deref(), Some("privateKey"));
        assert_eq!(got.bastion_key_path.as_deref(), Some("/keys/jump"));
        assert!(got.ssh_enabled);

        // Renames / folder moves round-trip the bastion fields too.
        let mut again = got.clone();
        again.name = "prod-renamed".into();
        store.upsert(&again).unwrap();
        let got2 = store.get(&p.id).unwrap().unwrap();
        assert_eq!(got2.bastion_host, got.bastion_host);
        assert_eq!(got2.bastion_key_path, got.bastion_key_path);

        let _ = std::fs::remove_file(&path);
    }

    /// #2150 review: a folder-move upsert arrives from a LiveConnection that
    /// carries no bastion fields — the COALESCE upsert must preserve the
    /// persisted form instead of NULLing it.
    #[test]
    fn folder_move_upsert_preserves_bastion() {
        let (store, path) = temp_store();
        let mut p = ConnectionProfile::new_postgres("prod", "db.example.com", 5432, "app", "u");
        p.bastion_host = Some("bastion".into());
        p.bastion_port = Some(22);
        p.bastion_username = Some("su".into());
        p.bastion_auth = Some("password".into());
        store.upsert(&p).unwrap();

        let mut moved = ConnectionProfile::new_postgres("prod", "db.example.com", 5432, "app", "u");
        moved.id = p.id.clone();
        moved.folder_id = Some("folder-9".into());
        store.upsert(&moved).unwrap();

        let got = store.get(&p.id).unwrap().expect("present");
        assert_eq!(got.bastion_host.as_deref(), Some("bastion"));
        assert_eq!(got.bastion_port, Some(22));
        assert_eq!(got.bastion_username.as_deref(), Some("su"));
        assert_eq!(got.bastion_auth.as_deref(), Some("password"));
        assert_eq!(got.folder_id.as_deref(), Some("folder-9"));
        let _ = std::fs::remove_file(&path);
    }

    /// #2020: the canonical ssl mode persists like any other profile field,
    /// survives the ON CONFLICT upsert, and defaults to None (= driver
    /// default `prefer`).
    #[test]
    fn ssl_mode_round_trip() {
        let (store, path) = temp_store();
        let mut p = ConnectionProfile::new_postgres("prod", "db.example.com", 5432, "app", "u");
        assert!(p.ssl_mode.is_none());
        p.ssl_mode = Some("require".into());
        store.upsert(&p).unwrap();

        let got = store.get(&p.id).unwrap().expect("present");
        assert_eq!(got.ssl_mode.as_deref(), Some("require"));
        assert_eq!(
            store.list().unwrap()[0].ssl_mode.as_deref(),
            Some("require")
        );

        // The ON CONFLICT path keeps the mode — rename-style upserts must
        // not silently wipe it.
        let mut again = got.clone();
        again.name = "prod-renamed".into();
        store.upsert(&again).unwrap();
        assert_eq!(
            store.get(&p.id).unwrap().unwrap().ssl_mode.as_deref(),
            Some("require")
        );

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn rejects_empty_name() {
        let (store, path) = temp_store();
        let mut p = ConnectionProfile::new_sqlite("x", "/tmp/x.db");
        p.name = "  ".into();
        let err = store.upsert(&p).unwrap_err();
        assert!(matches!(err, ProfileStoreError::Invalid { .. }));
        let _ = std::fs::remove_file(&path);
    }

    /// #2375: an extension-driver connection persists the driver id, the
    /// contributing manifest id and the options bag — and comes back
    /// byte-identical through list AND get (the migration-6 columns).
    #[test]
    fn extension_driver_profile_round_trips() {
        let (store, path) = temp_store();
        let mut p =
            ConnectionProfile::new_postgres("analytics", "ch.example", 8123, "default", "default");
        p.driver = DriverKind::Extension("clickhouse".into());
        p.extension_id = Some("queryahub.clickhouse-driver".into());
        p.driver_options = Some(r#"{"safeMode":true,"sslMode":"require"}"#.into());
        store.upsert(&p).unwrap();

        let listed = store.list().unwrap();
        assert_eq!(listed.len(), 1);
        let got = &listed[0];
        assert_eq!(got.driver, DriverKind::Extension("clickhouse".into()));
        assert_eq!(
            got.extension_id.as_deref(),
            Some("queryahub.clickhouse-driver")
        );
        assert_eq!(
            got.driver_options.as_deref(),
            Some(r#"{"safeMode":true,"sslMode":"require"}"#)
        );

        let fetched = store.get(&p.id).unwrap().expect("present");
        assert_eq!(fetched.driver, got.driver);
        assert_eq!(fetched.extension_id, got.extension_id);
        assert_eq!(fetched.driver_options, got.driver_options);

        // The serde wire form is the bare driver id — the TS payload for
        // a saved connection stays one word (parity: ConnectionRow).
        let json = serde_json::to_value(got).unwrap();
        assert_eq!(json["driver"], serde_json::json!("clickhouse"));

        let _ = std::fs::remove_file(&path);
    }

    /// #2093: the ER diagram layout round-trips per connection + scope —
    /// one payload per key, an overwrite replaces, and a deleted connection
    /// takes its layouts with it (the cascade).
    #[test]
    fn erd_layout_round_trip_and_cascade() {
        let (store, path) = temp_store();
        let p = ConnectionProfile::new_sqlite("shop", "/tmp/shop.db");
        store.upsert(&p).unwrap();

        // Unset reads as None, never an error.
        assert_eq!(store.read_erd_layout(&p.id, "shop").unwrap(), None);

        let payload = r#"{"v":1,"positions":{"users":[10.0,20.0]}}"#;
        store.write_erd_layout(&p.id, "shop", payload).unwrap();
        assert_eq!(
            store.read_erd_layout(&p.id, "shop").unwrap().as_deref(),
            Some(payload)
        );
        // Another scope of the same connection is untouched.
        assert_eq!(store.read_erd_layout(&p.id, "analytics").unwrap(), None);

        // Overwrite replaces the row.
        store.write_erd_layout(&p.id, "shop", "{}").unwrap();
        assert_eq!(
            store.read_erd_layout(&p.id, "shop").unwrap().as_deref(),
            Some("{}")
        );

        // The layouts ride the connection's delete.
        store.delete(&p.id).unwrap();
        assert_eq!(store.read_erd_layout(&p.id, "shop").unwrap(), None);

        let _ = std::fs::remove_file(&path);
    }

    /// #2098: `mcp_activity` — record/list round trip newest-first, the
    /// [K_MCP_ACTIVITY_CAP] trim keeps only the newest rows, clear empties.
    #[test]
    fn mcp_activity_round_trip_and_cap() {
        let (store, path) = temp_store();
        let entry = |tool: &str, rows: i64| McpActivityEntry {
            recorded_at: "2026-12-15T10:00:00.000000Z".into(),
            client: "claude".into(),
            tool: tool.into(),
            connection_id: Some("c1".into()),
            connection_name: Some("shop".into()),
            sql_text: Some("SELECT 1".into()),
            row_count: Some(rows),
            duration_ms: 7,
            error: None,
            refusal_rule: None,
        };

        store.record_mcp_activity(&entry("run_query", 2)).unwrap();
        store.record_mcp_activity(&entry("list_tables", 0)).unwrap();

        let list = store.list_mcp_activity(50).unwrap();
        assert_eq!(list.len(), 2);
        // Newest first (the Flutter `ORDER BY id DESC`).
        assert_eq!(list[0].tool, "list_tables");
        assert_eq!(list[1].tool, "run_query");
        assert_eq!(list[1].row_count, Some(2));
        assert_eq!(list[1].duration_ms, 7);
        assert_eq!(list[1].connection_name.as_deref(), Some("shop"));
        assert_eq!(list[1].client, "claude");

        // The cap: 200 rows survive, the oldest are trimmed away.
        for i in 0..(K_MCP_ACTIVITY_CAP + 25) {
            store.record_mcp_activity(&entry("run_query", i)).unwrap();
        }
        let list = store.list_mcp_activity(1000).unwrap();
        assert_eq!(list.len() as i64, K_MCP_ACTIVITY_CAP);
        // The newest recorded row is `K_MCP_ACTIVITY_CAP + 24`.
        assert_eq!(list[0].row_count, Some(K_MCP_ACTIVITY_CAP + 24));

        store.clear_mcp_activity().unwrap();
        assert!(store.list_mcp_activity(50).unwrap().is_empty());

        let _ = std::fs::remove_file(&path);
    }
}
