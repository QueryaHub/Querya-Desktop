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
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const SCHEMA_VERSION: i32 = 11;

/// The `app_settings` key holding the recent-connection id list — the
/// Flutter `AppSettingsKeys.recentConnectionIds` parity (#2108).
const RECENT_CONNECTION_IDS_KEY: &str = "recent_connection_ids";

/// Flutter `kMaxRecentConnections` — the hero's Recent section cap.
const MAX_RECENT_CONNECTIONS: usize = 5;

/// One SERVERS folder — the Flutter `folders` table parity (#2108): the
/// id rides from the frontend (`folder-<uuid>`), the name is unique and
/// case-sensitive here (the store's duplicate check is case-insensitive).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
}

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
    /// UTC epoch seconds as a decimal string (#2038) — the shared
    /// `querya.db` format both apps write; the TS side mirrors it with
    /// `nowEpochSeconds()` in `api/connection.ts`.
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
    /// Environment tag (#2105): `development` | `staging` | `production` —
    /// the Flutter `ConnectionRow.environment` parity. The badge (title /
    /// status bar) and the chrome tints read it; `None` = untagged, which
    /// is also the legacy default (Flutter reads an untagged connection as
    /// null — `ConnectionEnvironment.fromDriverOptions`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
}

impl ConnectionProfile {
    pub fn new_sqlite(name: impl Into<String>, path: impl Into<String>) -> Self {
        let now = now_epoch_secs();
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
            environment: None,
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
        let now = now_epoch_secs();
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
            environment: None,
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
        let now = now_epoch_secs();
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
            environment: None,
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
        let now = now_epoch_secs();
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
            environment: None,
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
        let now = now_epoch_secs();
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
            environment: None,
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
        self.updated_at = now_epoch_secs();
    }
}

/// Tagged like ConnectionError — the old manual Serialize flattened every
/// variant to a bare string, so the UI could not branch on codes (#2126).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProfileStoreError {
    Io { message: String },
    Db { message: String },
    Invalid { message: String },
    /// #2687: the store's mutex was poisoned by another task — a LOGIC
    /// fault, not an IO failure (#2126: the UI branches on kind, and a
    /// poisoned lock used to surface as `Io`, misrouting the logic fault).
    Poisoned,
}

impl std::fmt::Display for ProfileStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io { message } | Self::Db { message } | Self::Invalid { message } => {
                f.write_str(message)
            }
            Self::Poisoned => f.write_str("profile store lock poisoned"),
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

/// The `app_settings` key holding the headless MCP's shared-connection id
/// list — the [`ProfileStore::set_mcp_shared_ids`](Self) / headless
/// `shared_ids` parity (#2039; Flutter `McpAccessStore.settingsKey`).
pub const SHARED_KEY: &str = "mcp_read_connection_ids";

/// Unpinned rows kept per connection in `sql_query_history` — Flutter
/// `kDefaultSqlHistoryCap` parity (#2081).
pub const K_SQL_HISTORY_CAP: i64 = 100;

/// One SQL history row (#2081) — the Flutter `sql_query_history` /
/// `SqlQueryHistoryEntry` parity, per connection. The favorites stretch
/// rides the same table: `pinned` rows survive the cap's pruning.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SqlHistoryEntry {
    pub id: i64,
    pub connection_id: String,
    pub sql_text: String,
    /// UTC ISO-8601.
    pub recorded_at: String,
    pub pinned: bool,
}

fn now_utc_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros, true)
}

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
///
/// #2107: the connection is optional — a corrupt/locked `querya.db` at
/// startup leaves the store DEFERRED ([`ProfileStore::deferred`]) instead of
/// killing the app: every command then reports the saved open error (the
/// Flutter recovery screen detects the failure through `LocalDb.open()`
/// throwing), until a recovery action opens it. `startup_error` clones out
/// through the commands; `conn`/`path` swap under their mutexes on
/// [`try_open`](Self::try_open) / [`open_safe_mode`](Self::open_safe_mode).
#[derive(Debug)]
pub struct ProfileStore {
    conn: Mutex<Option<Connection>>,
    path: Mutex<PathBuf>,
    startup_error: Mutex<Option<ProfileStoreError>>,
}

/// Guard handed to store methods — derefs to the live connection, or the
/// caller never gets one (a deferred store errors before this exists).
struct ConnGuard<'a>(MutexGuard<'a, Option<Connection>>);

impl std::ops::Deref for ConnGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        self.0
            .as_ref()
            .expect("ConnGuard is only built over a live connection")
    }
}

impl ProfileStore {
    /// Default on-disk location: `{data_dir}/querya_desktop/querya.db`
    /// (Flutter LocalDb folder name; Tauri-only file until shared migration).
    /// #2106: `data_dir` resolves through [`crate::portable::data_directory`]
    /// — the portable `QueryaData` sidecar when the app runs portable (env /
    /// marker), else OS application-support. One resolver, not per-caller.
    pub fn default_path() -> PathBuf {
        crate::portable::data_directory()
            .join("querya_desktop")
            .join("querya.db")
    }

    pub fn open_default() -> Result<Self, ProfileStoreError> {
        Self::open(Self::default_path())
    }

    pub fn open(path: impl AsRef<Path>) -> Result<Self, ProfileStoreError> {
        let path = path.as_ref().to_path_buf();
        let conn = open_connection(&path)?;
        Ok(Self {
            conn: Mutex::new(Some(conn)),
            path: Mutex::new(path),
            startup_error: Mutex::new(None),
        })
    }

    /// #2107: a store whose startup open failed — commands report `error`
    /// until a recovery action ([`try_open`], [`unlock_and_open`],
    /// [`open_safe_mode`]) opens the database.
    pub fn deferred(path: PathBuf, error: ProfileStoreError) -> Self {
        Self {
            conn: Mutex::new(None),
            path: Mutex::new(path),
            startup_error: Mutex::new(Some(error)),
        }
    }

    pub fn path(&self) -> PathBuf {
        self.locked_path().unwrap_or_default()
    }

    /// #2107: the startup open error, when the store is deferred. `None`
    /// once a recovery action opened the database.
    pub fn startup_error(&self) -> Option<ProfileStoreError> {
        self.startup_error.lock().ok()?.clone()
    }

    /// #2107 retry (Flutter `LocalDb.open()` in the recovery screen): open
    /// (or re-open) the database at the store's current path. Success
    /// clears the startup error, so every command works again.
    pub fn try_open(&self) -> Result<(), ProfileStoreError> {
        let path = self.locked_path()?;
        let conn = open_connection(&path)?;
        *locked(&self.conn)? = Some(conn);
        *locked(&self.startup_error)? = None;
        Ok(())
    }

    /// #2107 unlock (Flutter `removeWalAndLockFiles` + reopen): drop stale
    /// WAL/SHM/lock sidecars — a crash or a second instance can leave them
    /// behind — then retry the open. Flutter parity: the sidecars go only
    /// AFTER the connection closes (`LocalDb.removeWalAndLockFiles` calls
    /// `close()` first) — a live WAL is never deleted under an open
    /// connection. A failed reopen records its error as the startup error.
    pub fn unlock_and_open(&self) -> Result<(), ProfileStoreError> {
        *locked(&self.conn)? = None;
        self.remove_lock_files();
        match self.try_open() {
            Ok(()) => Ok(()),
            Err(e) => {
                *locked(&self.startup_error)? = Some(e.clone());
                Err(e)
            }
        }
    }

    /// #2107 backup (Flutter `backupDatabaseFile`): copy `querya.db` (and
    /// any `-wal`) to `querya.db.corrupted.<timestamp>.bak` next to it and
    /// return the backup path.
    pub fn backup_database_file(&self) -> Result<String, ProfileStoreError> {
        let path = self.locked_path()?;
        if !path.exists() {
            return Err(ProfileStoreError::Io {
                message: format!("Database file does not exist: {}", path.display()),
            });
        }
        let timestamp = chrono::Local::now()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            .replace(':', "-");
        let backup = format!("{}.corrupted.{timestamp}.bak", path.display());
        std::fs::copy(&path, &backup)?;
        let wal = format!("{}-wal", path.display());
        if Path::new(&wal).exists() {
            // Flutter copies the WAL best-effort (logIgnored).
            let _ = std::fs::copy(&wal, format!("{backup}-wal"));
        }
        Ok(backup)
    }

    /// #2107 safe mode (Flutter `AppDataRoot.setSafeModeRootPath` + reopen):
    /// move the store to a fresh `{temp}/querya_safe_mode_<ts>/querya.db` —
    /// the corrupt file stays untouched on disk.
    pub fn open_safe_mode(&self) -> Result<(), ProfileStoreError> {
        let timestamp = chrono::Local::now()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            .replace(':', "-");
        let dir = std::env::temp_dir().join(format!("querya_safe_mode_{timestamp}"));
        let path = dir.join("querya.db");
        let conn = open_connection(&path)?;
        *locked(&self.path)? = path;
        *locked(&self.conn)? = Some(conn);
        *locked(&self.startup_error)? = None;
        Ok(())
    }

    fn locked_path(&self) -> Result<PathBuf, ProfileStoreError> {
        let path = locked(&self.path)?;
        Ok(path.clone())
    }

    fn remove_lock_files(&self) {
        let Ok(path) = self.locked_path() else {
            return;
        };
        for suffix in ["-wal", "-shm", "-lock"] {
            let sidecar = format!("{}{suffix}", path.display());
            // Flutter deletes best-effort (logIgnored) — a missing sidecar
            // is the normal case.
            let _ = std::fs::remove_file(&sidecar);
        }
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
        let mut stmt = conn.prepare_cached(
            "SELECT id, driver, name, path, host, port, username, database_name,
                    folder_id, sort_order, created_at, updated_at, ssh_enabled,
                    bastion_host, bastion_port, bastion_username, bastion_auth, bastion_key_path,
                    ssl_mode, read_only, extension_id, driver_options,
                    connection_string, environment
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
                    connection_string, environment
             FROM connections WHERE id = ?1",
            params![id],
            row_to_profile,
        )
        .optional()
        .map_err(Into::into)
    }

    /// Insert or replace. Never writes a secret into the password column
    /// (the keyring owns it, #1878) and never erases one (#2038): the
    /// COALESCE keeps a Flutter-written password unless the row supplies
    /// a new secret. `connection_string` rides the profile and the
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
                password, connection_string, environment
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                ?9, ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17, ?18, ?19,
                ?20, ?21, ?22,
                NULL, ?23, ?24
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
                -- COALESCE (#2038): a rename / folder move arriving from a
                -- profile without a secret must not erase the password
                -- Flutter wrote into the shared querya.db; a new secret in
                -- the excluded row wins. Tauri's own upsert always passes
                -- NULL (the keyring owns it, #1878), so today this keeps.
                password = COALESCE(excluded.password, connections.password),
                -- Plain excluded, the Flutter `updateConnection` semantics
                -- (#2101 follow-up): a profile without the URI clears the
                -- column (host-mode edit — do not resurrect a previous URI).
                -- The callers that must keep it carry it: the connect
                -- commands' loaded profile and the LiveConnection →
                -- toProfile round trip.
                connection_string = excluded.connection_string,
                -- The environment tag rides the plain excluded write
                -- (#2105) like the URI does: the round-tripping callers
                -- (toProfile, the connect commands' loaded profile) carry
                -- it, so a folder move / edit cannot drop the tag.
                environment = excluded.environment",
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
                profile.environment,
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
            params![connection_id, scope, payload, now_epoch_secs()],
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
        let mut stmt = conn.prepare_cached(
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

    /// All folders in creation order (#2108 — Flutter `getFolders` parity;
    /// the Tauri store keeps the frontend string ids).
    pub fn list_folders(&self) -> Result<Vec<Folder>, ProfileStoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, sort_order FROM folders ORDER BY sort_order ASC, name ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Folder {
                id: r.get(0)?,
                name: r.get(1)?,
                sort_order: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Insert or replace one folder (#2108). A new row joins at the end of
    /// the order; the ON CONFLICT path renames in place. The frontend
    /// generates the id and owns the duplicate-name check — this only
    /// validates what the UI could not have caught (the UNIQUE name still
    /// rejects a case-variant collision).
    pub fn upsert_folder(&self, id: &str, name: &str) -> Result<(), ProfileStoreError> {
        if id.trim().is_empty() {
            return Err(ProfileStoreError::Invalid {
                message: "folder id is empty".into(),
            });
        }
        let name = name.trim();
        if name.is_empty() {
            return Err(ProfileStoreError::Invalid {
                message: "folder name is empty".into(),
            });
        }
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO folders (id, name, sort_order)
             VALUES (?1, ?2, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM folders))
             ON CONFLICT(id) DO UPDATE SET name = excluded.name",
            params![id.trim(), name],
        )?;
        Ok(())
    }

    pub fn delete_folder(&self, id: &str) -> Result<bool, ProfileStoreError> {
        let conn = self.lock()?;
        let n = conn.execute("DELETE FROM folders WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    /// Appends one executed SQL statement for the connection and keeps the
    /// newest `cap` unpinned rows (#2081 — Flutter `recordSqlQueryHistory`
    /// parity; the bucket here is the connection, Tauri SQL runs have no
    /// per-tab database). `None` = [K_SQL_HISTORY_CAP]. Pinned (favorite)
    /// rows survive the prune. Blank text is skipped like Flutter's trim
    /// guard. The `historyMax` preference flows through `cap` (#2039).
    pub fn record_sql_history(
        &self,
        connection_id: &str,
        sql_text: &str,
        cap: Option<i64>,
    ) -> Result<(), ProfileStoreError> {
        let sql = sql_text.trim();
        if sql.is_empty() {
            return Ok(());
        }
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO sql_query_history (connection_id, sql_text, recorded_at)
             VALUES (?1, ?2, ?3)",
            params![connection_id, sql, now_utc_iso()],
        )?;
        conn.execute(
            "DELETE FROM sql_query_history
             WHERE connection_id = ?1 AND pinned = 0 AND id NOT IN (
                SELECT id FROM sql_query_history
                WHERE connection_id = ?1 AND pinned = 0
                ORDER BY id DESC LIMIT ?2
             )",
            params![connection_id, cap.unwrap_or(K_SQL_HISTORY_CAP)],
        )?;
        Ok(())
    }

    /// Writes the headless MCP's shared-connection list (the
    /// `mcp_read_connection_ids` `app_settings` key — [`SHARED_KEY`]
    /// parity, the headless process reads it on its own startup) from the
    /// GUI's `mcpSharedIds` preference (#2039).
    pub fn set_mcp_shared_ids(&self, ids: &[String]) -> Result<(), ProfileStoreError> {
        let json = serde_json::to_string(ids).map_err(|e| ProfileStoreError::Io {
            message: e.to_string(),
        })?;
        self.write_app_setting(SHARED_KEY, &json)
    }

    /// The connection's history, pinned rows first then newest first
    /// (#2081 — Flutter `listSqlQueryHistory` parity).
    pub fn list_sql_history(
        &self,
        connection_id: &str,
        limit: i64,
    ) -> Result<Vec<SqlHistoryEntry>, ProfileStoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare_cached(
            "SELECT id, connection_id, sql_text, recorded_at, pinned
             FROM sql_query_history
             WHERE connection_id = ?1
             ORDER BY pinned DESC, id DESC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![connection_id, limit], |row| {
            Ok(SqlHistoryEntry {
                id: row.get(0)?,
                connection_id: row.get(1)?,
                sql_text: row.get(2)?,
                recorded_at: row.get(3)?,
                pinned: row.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Drops every history row of the connection (#2081 — the dialog's
    /// Clear; Flutter `clearSqlQueryHistoryForConnection` parity). The FK
    /// cascade handles connection deletes.
    pub fn clear_sql_history(&self, connection_id: &str) -> Result<(), ProfileStoreError> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM sql_query_history WHERE connection_id = ?1",
            params![connection_id],
        )?;
        Ok(())
    }

    /// Pin/unpin one row — the favorites stretch (#2081). A miss is a no-op.
    pub fn set_sql_history_pinned(&self, id: i64, pinned: bool) -> Result<(), ProfileStoreError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE sql_query_history SET pinned = ?2 WHERE id = ?1",
            params![id, pinned],
        )?;
        Ok(())
    }

    /// The persisted recent-connection ids, newest first (#2108 — the
    /// Flutter `getRecentConnectionIds` parity). A corrupt or unset value
    /// reads as empty instead of erroring, like `app_setting`.
    pub fn recent_connection_ids(&self) -> Result<Vec<String>, ProfileStoreError> {
        let raw = self.app_setting(RECENT_CONNECTION_IDS_KEY)?;
        let Some(raw) = raw.filter(|s| !s.trim().is_empty()) else {
            return Ok(Vec::new());
        };
        let Ok(parsed) = serde_json::from_str::<Vec<String>>(&raw) else {
            return Ok(Vec::new());
        };
        let mut out: Vec<String> = Vec::new();
        for id in parsed {
            let id = id.trim().to_owned();
            if id.is_empty() || out.contains(&id) {
                continue;
            }
            out.push(id);
            if out.len() >= MAX_RECENT_CONNECTIONS {
                break;
            }
        }
        Ok(out)
    }

    /// Record one connection as the most recently used (#2108 — the
    /// Flutter `recordRecentConnection` parity): move the id to the front,
    /// keep the newest five.
    pub fn record_recent_connection(&self, id: &str) -> Result<(), ProfileStoreError> {
        let id = id.trim();
        if id.is_empty() {
            return Err(ProfileStoreError::Invalid {
                message: "connection id is empty".into(),
            });
        }
        let current = self.recent_connection_ids()?;
        let mut next: Vec<String> = vec![id.to_owned()];
        next.extend(current.into_iter().filter(|c| c != id));
        next.truncate(MAX_RECENT_CONNECTIONS);
        let json = serde_json::to_string(&next).map_err(|e| ProfileStoreError::Io {
            message: e.to_string(),
        })?;
        self.write_app_setting(RECENT_CONNECTION_IDS_KEY, &json)
    }

    /// Insert or replace one `app_settings` value. The table belongs to the
    /// fixture seed (#2372), so the write self-creates it — the same
    /// idempotent shape `headless.rs` seeds with.
    fn write_app_setting(&self, key: &str, value: &str) -> Result<(), ProfileStoreError> {
        let conn = self.lock()?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY NOT NULL,
                value TEXT NOT NULL
             );",
        )?;
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, ?2)",
            params![key, value],
        )?;
        Ok(())
    }

    fn lock(&self) -> Result<ConnGuard<'_>, ProfileStoreError> {
        let guard = locked(&self.conn)?;
        if guard.is_none() {
            return Err(self.current_error());
        }
        Ok(ConnGuard(guard))
    }

    /// #2107: the error a deferred store reports — the saved startup open
    /// error, or the plain "not open" fallback (a store that never tried).
    fn current_error(&self) -> ProfileStoreError {
        self.startup_error
            .lock()
            .ok()
            .and_then(|e| e.clone())
            .unwrap_or_else(|| ProfileStoreError::Db {
                message: "profile store is not open".into(),
            })
    }
}

/// Lock a store mutex, mapping the poison like every other `lock` here.
fn locked<T>(m: &Mutex<T>) -> Result<MutexGuard<'_, T>, ProfileStoreError> {
    // #2687: a poisoned lock is the Poisoned kind — the UI branches on it
    // (#2126), and the old Io mapping misrouted the logic fault.
    m.lock()
        .map_err(|_| ProfileStoreError::Poisoned)
}

/// #2107: open + pragmas + migrations — the single open path shared by
/// `ProfileStore::open`, the recovery `try_open` and safe mode.
fn open_connection(path: &Path) -> Result<Connection, ProfileStoreError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA synchronous = NORMAL;",
    )?;
    migrate(&conn)?;
    Ok(conn)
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
                driver_options TEXT,
                -- The environment tag (#2105): `development` | `staging` |
                -- `production`; NULL = untagged (the legacy default — the
                -- v10 gate re-creates the column for the pre-v10 ones).
                environment TEXT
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
             );
             -- #2108: the SERVERS folders (the same DDL as the v9 gate —
             -- flutter `folders` table parity, TEXT ids for the frontend's
             -- `folder-<uuid>` vocabulary) and the settings table the
             -- recents list rides in (#2372's fixture seeds it too).
             CREATE TABLE IF NOT EXISTS folders (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL UNIQUE,
                sort_order INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY NOT NULL,
                value TEXT NOT NULL
             );
             -- #2081: the SQL query history (the same DDL as the v11 gate —
             -- fresh-database rule; flutter `sql_query_history` parity with
             -- TEXT connection ids and the favorites `pinned` flag).
             CREATE TABLE IF NOT EXISTS sql_query_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                connection_id TEXT NOT NULL
                  REFERENCES connections(id) ON DELETE CASCADE,
                sql_text TEXT NOT NULL,
                recorded_at TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0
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

    if current < 9 {
        // #2108: the SERVERS folders and the settings table the persisted
        // recents ride in. Same self-heal idempotence as the v7 gate —
        // CREATE TABLE IF NOT EXISTS.
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS folders (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL UNIQUE,
                sort_order INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY NOT NULL,
                value TEXT NOT NULL
             );",
        )?;
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![9],
        )?;
    }

    if current < 10 {
        // #2105: the environment tag column. Idempotent self-heal, same as
        // the ssl_mode ALTER (#2020) — a half-applied migration must not
        // fail the batch. Legacy rows keep NULL (untagged): the Flutter
        // default reads an untagged connection as null, and the badge /
        // chrome tints simply stay hidden until the user tags it.
        let has_env_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('connections')
             WHERE name = 'environment'",
            [],
            |r| r.get(0),
        )?;
        if !has_env_col {
            conn.execute_batch(
                "ALTER TABLE connections ADD COLUMN environment TEXT;",
            )?;
        }
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![10],
        )?;
    }

    if current < 11 {
        // #2081: the SQL query history table. Same self-heal idempotence as
        // the v7 gate — CREATE TABLE IF NOT EXISTS.
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS sql_query_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                connection_id TEXT NOT NULL
                  REFERENCES connections(id) ON DELETE CASCADE,
                sql_text TEXT NOT NULL,
                recorded_at TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0
             );",
        )?;
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            params![11],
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
        environment: row.get(23)?,
    })
}

/// UTC epoch seconds as a decimal string — the shared `querya.db`
/// timestamp format (#2038: the old `now_rfc3339` name lied; nothing here
/// emits RFC 3339). Sub-second resolution is not needed: the columns are
/// sort/debug stamps, and Flutter's `LocalDb` writes the same format.
fn now_epoch_secs() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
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
    fn default_path_resolves_through_the_portable_helper() {
        // #2106: ONE resolver — the path hangs off data_directory() (the
        // portable QueryaData sidecar when marked, else OS app-support).
        let path = ProfileStore::default_path();
        assert!(path.starts_with(crate::portable::data_directory()));
        assert!(path.ends_with("querya_desktop/querya.db"));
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

    /// #2038: a password Flutter wrote into the shared `querya.db`
    /// survives a Tauri rename / folder-move upsert (the old
    /// `password = NULL` erased it), and the timestamps stay epoch-seconds
    /// strings — the format [`now_epoch_secs`] documents.
    #[test]
    fn flutter_written_password_survives_rename_upsert() {
        let (store, path) = temp_store();
        let p = ConnectionProfile::new_sqlite("shop", "/tmp/shop.db");
        store.upsert(&p).unwrap();

        // Simulate Flutter's write of the secret into the shared row.
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute(
                "UPDATE connections SET password = ?1 WHERE id = ?2",
                params!["flutter-secret", p.id],
            )
            .unwrap();
        }

        let mut renamed = store.get(&p.id).unwrap().expect("present");
        renamed.name = "shop-renamed".into();
        renamed.folder_id = Some("folder-2".into());
        renamed.touch();
        store.upsert(&renamed).unwrap();

        let conn = Connection::open(&path).unwrap();
        let (pw, _cs): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT password, connection_string FROM connections WHERE id = ?1",
                params![p.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(pw.as_deref(), Some("flutter-secret"));
        assert!(p.updated_at.parse::<u64>().is_ok());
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

    /// #2105: the environment tag round-trips through upsert/get/list, a
    /// tag-less upsert clears it (the menu's "None" path), and the v10
    /// gate re-adds the column on a pre-v10 database — where the legacy
    /// rows read untagged, the Flutter default.
    #[test]
    fn environment_round_trip_and_v10_migration() {
        let (store, path) = temp_store();
        let mut p =
            ConnectionProfile::new_postgres("prod", "db.example.com", 5432, "app", "u");
        assert!(p.environment.is_none());
        p.environment = Some("production".into());
        store.upsert(&p).unwrap();

        let got = store.get(&p.id).unwrap().expect("present");
        assert_eq!(got.environment.as_deref(), Some("production"));
        assert_eq!(
            store.list().unwrap()[0].environment.as_deref(),
            Some("production")
        );

        // The wire form carries the tag (the TS side narrows it).
        let json = serde_json::to_value(&got).unwrap();
        assert_eq!(json["environment"], serde_json::json!("production"));

        // A tag-less upsert clears the tag.
        let mut untagged = got.clone();
        untagged.environment = None;
        store.upsert(&untagged).unwrap();
        assert_eq!(store.get(&p.id).unwrap().unwrap().environment, None);

        // The v10 gate: roll the version rows back to 9 and drop the
        // column — the reopen re-runs the gate, and the legacy row reads
        // untagged. (#2105: a fresh database stamps SCHEMA_VERSION
        // directly, so the rollback inserts the pre-v10 row instead of
        // only deleting the v10 one — else the v1 gate re-stamps 10.)
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute("DELETE FROM schema_migrations", [])
                .unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version) VALUES (9)",
                [],
            )
            .unwrap();
            conn.execute("ALTER TABLE connections DROP COLUMN environment", [])
                .unwrap();
        }
        let migrated = ProfileStore::open(&path).unwrap();
        assert_eq!(migrated.get(&p.id).unwrap().unwrap().environment, None);
        // The re-added column takes a tag again.
        let mut retagged = migrated.get(&p.id).unwrap().unwrap();
        retagged.environment = Some("staging".into());
        migrated.upsert(&retagged).unwrap();
        assert_eq!(
            migrated.get(&p.id).unwrap().unwrap().environment.as_deref(),
            Some("staging")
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

    /// #2108: folders persist in the profiles store — create/list keeps the
    /// insertion order, a same-id upsert renames in place, and delete removes.
    #[test]
    fn folders_persistence_round_trip() {
        let (store, path) = temp_store();
        assert!(store.list_folders().unwrap().is_empty());

        let p = ConnectionProfile::new_sqlite("shop", "/tmp/shop.db");
        store.upsert(&p).unwrap();

        store.upsert_folder("folder-a", "Prod").unwrap();
        store.upsert_folder("folder-b", "Samples").unwrap();
        let listed = store.list_folders().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].name, "Prod");
        assert_eq!(listed[1].name, "Samples");

        // Rename in place: the id keeps its slot, the name replaces.
        store.upsert_folder("folder-a", "Production").unwrap();
        let listed = store.list_folders().unwrap();
        assert_eq!(listed[0].name, "Production");
        assert_eq!(listed[0].id, "folder-a");

        store.delete_folder("folder-a").unwrap();
        assert!(!store.delete_folder("folder-a").unwrap());
        assert_eq!(store.list_folders().unwrap().len(), 1);

        // Validation: an empty id or name is rejected, not stored.
        assert!(matches!(
            store.upsert_folder(" ", "x"),
            Err(ProfileStoreError::Invalid { .. })
        ));
        assert!(matches!(
            store.upsert_folder("folder-c", "  "),
            Err(ProfileStoreError::Invalid { .. })
        ));

        // The folders survive a reopen of the same file.
        drop(store);
        let reopened = ProfileStore::open(&path).unwrap();
        assert_eq!(reopened.list_folders().unwrap().len(), 1);

        // A pre-v9 database (the gate's own path): roll the version rows
        // back to 8 and drop the table back — the reopen re-runs the v9
        // gate and the connections keep reading. (#2105: a fresh database
        // stamps SCHEMA_VERSION directly, so the rollback inserts the
        // pre-v9 row instead of only deleting the v9 one — else the v1
        // gate re-stamps the current version.)
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute("DELETE FROM schema_migrations", [])
                .unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version) VALUES (8)",
                [],
            )
            .unwrap();
            conn.execute("DROP TABLE folders", []).unwrap();
        }
        let migrated = ProfileStore::open(&path).unwrap();
        assert!(migrated.list_folders().unwrap().is_empty());
        assert_eq!(migrated.list().unwrap().len(), 1);

        let _ = std::fs::remove_file(&path);
    }

    /// #2108: the recents list persists — record moves an id to the front
    /// and trims to the newest five (the Flutter `recordRecentConnection`
    /// parity), and the list survives a reopen.
    #[test]
    fn recents_persistence_records_and_trims() {
        let (store, path) = temp_store();
        assert!(store.recent_connection_ids().unwrap().is_empty());

        for id in ["c1", "c2", "c3", "c4", "c5", "c6"] {
            store.record_recent_connection(id).unwrap();
        }
        // Newest first, capped at five — c1 fell off.
        assert_eq!(
            store.recent_connection_ids().unwrap(),
            vec!["c6", "c5", "c4", "c3", "c2"]
        );

        // Re-recording an existing id moves it to the front, no duplicate.
        store.record_recent_connection("c3").unwrap();
        assert_eq!(
            store.recent_connection_ids().unwrap(),
            vec!["c3", "c6", "c5", "c4", "c2"]
        );

        // The list survives a reopen of the same file.
        store.record_recent_connection("c7").unwrap();
        drop(store);
        let reopened = ProfileStore::open(&path).unwrap();
        assert_eq!(
            reopened.recent_connection_ids().unwrap(),
            vec!["c7", "c3", "c6", "c5", "c4"]
        );
        // A corrupt value reads as empty instead of erroring.
        reopened
            .write_app_setting(RECENT_CONNECTION_IDS_KEY, "[oops")
            .unwrap();
        assert!(reopened.recent_connection_ids().unwrap().is_empty());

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

    /// #2081: `sql_query_history` — record/list is per connection, newest
    /// first; the cap trims only the oldest unpinned rows of THAT bucket;
    /// pinned rows survive; clear empties; the connection delete cascades.
    #[test]
    fn sql_history_round_trip_per_connection_and_cap() {
        let (store, path) = temp_store();
        let a = ConnectionProfile::new_sqlite("shop", "/tmp/shop.db");
        let b = ConnectionProfile::new_sqlite("analytics", "/tmp/analytics.db");
        store.upsert(&a).unwrap();
        store.upsert(&b).unwrap();

        store.record_sql_history(&a.id, "SELECT 1", None).unwrap();
        store.record_sql_history(&a.id, "  ", None).unwrap(); // the trim guard
        store.record_sql_history(&b.id, "SELECT 2", None).unwrap();

        // Per connection, newest first, the text trimmed as stored.
        let list_a = store.list_sql_history(&a.id, 50).unwrap();
        assert_eq!(list_a.len(), 1);
        assert_eq!(list_a[0].sql_text, "SELECT 1");
        assert_eq!(list_a[0].connection_id, a.id);
        assert!(!list_a[0].recorded_at.is_empty());
        assert!(!list_a[0].pinned);
        assert_eq!(store.list_sql_history(&b.id, 50).unwrap().len(), 1);

        // The cap: the newest unpinned rows of the bucket survive.
        for i in 0..(K_SQL_HISTORY_CAP + 20) {
            store.record_sql_history(&a.id, &format!("SELECT {i}"), None).unwrap();
        }
        let list = store.list_sql_history(&a.id, 1000).unwrap();
        assert_eq!(list.len() as i64, K_SQL_HISTORY_CAP);
        assert_eq!(list[0].sql_text, format!("SELECT {}", K_SQL_HISTORY_CAP + 19));
        // The other connection's bucket is untouched by a's prune.
        assert_eq!(store.list_sql_history(&b.id, 50).unwrap().len(), 1);

        // The favorites stretch: pin the bucket's oldest row, then force
        // prunes — the pinned row survives and leads the list.
        let oldest_id = store.list_sql_history(&a.id, 1000).unwrap()
            [list.len() - 1]
            .id;
        store.set_sql_history_pinned(oldest_id, true).unwrap();
        store.record_sql_history(&a.id, "SELECT keep", None).unwrap();
        store.record_sql_history(&a.id, &"SELECT x".repeat(80), None).unwrap(); // force prunes
        let list = store.list_sql_history(&a.id, 1000).unwrap();
        assert_eq!(list[0].id, oldest_id);
        assert!(list[0].pinned);
        assert!(list.iter().any(|e| e.sql_text == "SELECT keep"));
        // Unpinning returns the row to the trim path — one more overflow
        // prune evicts it (it is the oldest unpinned row).
        store.set_sql_history_pinned(oldest_id, false).unwrap();
        store.record_sql_history(&a.id, "SELECT y", None).unwrap();
        assert!(!store
            .list_sql_history(&a.id, 1000)
            .unwrap()
            .iter()
            .any(|e| e.id == oldest_id));

        store.clear_sql_history(&a.id).unwrap();
        assert!(store.list_sql_history(&a.id, 50).unwrap().is_empty());
        assert_eq!(store.list_sql_history(&b.id, 50).unwrap().len(), 1);

        // The rows ride the connection's delete.
        store.delete(&a.id).unwrap();
        assert_eq!(store.list_sql_history(&b.id, 50).unwrap().len(), 1);

        let _ = std::fs::remove_file(&path);
    }

    /// #2039: the `historyMax` preference flows through the record cap —
    /// a custom `cap` prunes at its own bound, not `K_SQL_HISTORY_CAP`.
    #[test]
    fn sql_history_record_cap_override() {
        let (store, path) = temp_store();
        let a = ConnectionProfile::new_sqlite("shop", "/tmp/shop.db");
        store.upsert(&a).unwrap();
        for i in 0..10 {
            store.record_sql_history(&a.id, &format!("SELECT {i}"), Some(3)).unwrap();
        }
        let list = store.list_sql_history(&a.id, 1000).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].sql_text, "SELECT 9");
        assert_eq!(list[2].sql_text, "SELECT 7");
        let _ = std::fs::remove_file(&path);
    }

    /// #2039: the GUI's `mcpSharedIds` preference persists under the
    /// headless MCP's `mcp_read_connection_ids` key — the headless process
    /// reads it on its own startup (the `shared_ids` parity).
    #[test]
    fn mcp_shared_ids_round_trip() {
        let (store, path) = temp_store();
        let ids: Vec<String> = vec!["c1".to_string(), "c2".to_string()];
        store.set_mcp_shared_ids(&ids).unwrap();
        let raw = store
            .app_setting(SHARED_KEY)
            .unwrap()
            .expect("written");
        let parsed: Vec<String> = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed, ids);
        store.set_mcp_shared_ids(&[]).unwrap();
        let raw = store.app_setting(SHARED_KEY).unwrap().expect("written");
        assert_eq!(serde_json::from_str::<Vec<String>>(&raw).unwrap(), Vec::<String>::new());
        let _ = std::fs::remove_file(&path);
    }

    // ── #2107 startup recovery (the Flutter disaster-recovery parity) ──

    fn recovery_temp_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("querya_profiles_{tag}_{nanos}.db"))
    }

    /// Corrupt querya.db: the open fails, the deferred store reports the
    /// saved error on every command, and retry keeps failing while the file
    /// stays corrupt — until safe mode moves the store to a fresh database.
    #[test]
    fn corrupt_db_defers_startup_and_safe_mode_recovers() {
        let path = recovery_temp_path("corrupt");
        std::fs::write(&path, b"this is not a sqlite database at all").unwrap();

        let error = ProfileStore::open(&path).expect_err("corrupt file");
        let store = ProfileStore::deferred(path.clone(), error);

        assert!(store.startup_error().is_some());
        assert!(matches!(store.list(), Err(ProfileStoreError::Db { .. })));
        assert!(store.try_open().is_err());
        assert!(store.startup_error().is_some());

        // Safe mode: a fresh temp database — the store works, the error clears.
        store.open_safe_mode().unwrap();
        assert!(store.startup_error().is_none());
        assert!(store.list().unwrap().is_empty());

        let safe_dir = store.path().parent().expect("safe dir").to_path_buf();
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir_all(safe_dir);
    }

    /// Stale `-wal`/`-shm`/`-lock` sidecars after a crash: the unlock action
    /// removes them and the open succeeds (Flutter `removeWalAndLockFiles`).
    #[test]
    fn unlock_and_open_clears_stale_sidecars() {
        let path = recovery_temp_path("unlock");
        ProfileStore::open(&path).unwrap();
        for suffix in ["-wal", "-shm", "-lock"] {
            std::fs::write(format!("{}{suffix}", path.display()), b"stale").unwrap();
        }
        let store = ProfileStore::deferred(
            path.clone(),
            ProfileStoreError::Db {
                message: "database is locked".into(),
            },
        );

        store.unlock_and_open().unwrap();
        assert!(store.startup_error().is_none());
        assert!(store.list().unwrap().is_empty());
        // The stale sidecars are gone; whatever the reopen left is fresh.
        for suffix in ["-wal", "-shm", "-lock"] {
            let sidecar = std::fs::read(format!("{}{suffix}", path.display())).unwrap_or_default();
            assert_ne!(sidecar, b"stale");
        }

        let _ = std::fs::remove_file(&path);
    }

    /// Backup: the corrupt file is snapshotted to a timestamped `.bak` and the
    /// path returned; the store stays deferred (the user decides what is next).
    /// A missing database file is an error, not an empty backup.
    #[test]
    fn backup_database_file_snapshots_with_timestamp() {
        let path = recovery_temp_path("backup");
        let corrupt = b"this is not a sqlite database at all";
        std::fs::write(&path, corrupt).unwrap();
        let store = ProfileStore::deferred(
            path.clone(),
            ProfileStoreError::Db {
                message: "file is not a database".into(),
            },
        );

        let backup = store.backup_database_file().unwrap();
        assert!(backup.contains(".corrupted."));
        assert!(backup.ends_with(".bak"));
        assert_eq!(std::fs::read(&backup).unwrap(), corrupt);
        // The backup does not open the database.
        assert!(store.startup_error().is_some());

        let missing = ProfileStore::deferred(
            recovery_temp_path("backup-missing"),
            ProfileStoreError::Io {
                message: "no such file".into(),
            },
        );
        assert!(matches!(
            missing.backup_database_file(),
            Err(ProfileStoreError::Io { .. })
        ));

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&backup);
    }
}
