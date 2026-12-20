//! The driver-session runtime (#2375): the Tauri parity of the Flutter
//! `ExtensionDriverSession` (lib/core/extensions/extension_driver_session.dart)
//! — per-connection sessions on top of the extension host that speak the
//! 16-method wire protocol: `system.*` lifecycle, the `db.*` driver calls and
//! `commands.execute`.
//!
//! The wire contract is ported 1:1 from the Flutter param construction:
//!
//! - `connectionId` is the u64 the drivers type strictly (clickhouse-query-ext
//!   rpc handlers) — Flutter's `ConnectionRow.id` is a LocalDb rowid, so a
//!   stable FNV-1a hash of the Querya profile id fills that role; every
//!   method of a session sends the same value.
//! - `build_connect_params` mirrors `buildExtensionConnectParams`:
//!   `connectionString` (`http`/`https` per the TLS mode) when a host exists,
//!   bare host/port otherwise; the driver-options bag rides along with
//!   `safeMode`/`sslMode` lifted out, exactly like the Flutter session.
//! - `ensure_connected` mirrors `ensureConnected`: a failed inject+connect
//!   tears the child down before rethrowing; `test_connection` mirrors the
//!   ephemeral one-shot that reports `serverVersion`.
//! - The RECOMMENDED methods (capabilities/stats/metadata/cancel) stay
//!   strict here — the graceful fallbacks are the TS store's job, so the
//!   diagnostics ride one layer up (the Flutter `debugPrint` fallbacks).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Map, Value};

use super::host::{ExtHostError, ExtensionHost};
use super::manifest::ManifestDriverContribution;
use super::registry::{self, InstalledExtension};
use crate::connection::DriverKind;
use crate::profiles::ConnectionProfile;

/// The manifest `type` a driver extension declares.
pub const DRIVER_EXTENSION_TYPE: &str = "database_driver";

/// The wire id the driver children type as `connectionId` (u64 — Flutter's
/// `ConnectionRow.id` is a LocalDb rowid). Querya profile ids are strings:
/// a stable FNV-1a 64 keeps every method of a connection agreeing on one id
/// across restarts without inventing an allocation.
pub fn wire_connection_id(profile_id: &str) -> u64 {
    const OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = OFFSET;
    for byte in profile_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    hash
}

fn trimmed_nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

/// #2687: percent-encode a database name for the `scheme://host:port/DB`
/// connection string — `/` `:` and spaces are legal in a database name and
/// would otherwise break the path segment. Everything outside the
/// unreserved set (alphanumerics + `-_.~`) becomes `%XX`.
fn url_encode_path_segment(name: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(name.len());
    for byte in name.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => {
                out.push('%');
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 0xf) as usize] as char);
            }
        }
    }
    out
}

/// The Flutter `buildExtensionConnectParams` port: `connectionString`
/// (`scheme://host:port/database`) when a host exists — ClickHouse-style
/// http/https chosen from the profile's TLS mode — bare host/port otherwise.
/// The driver-options bag rides along with `safeMode`/`sslMode` lifted out
/// (Flutter `_injectAndConnect` removes both before spreading `options`).
fn build_connect_params(
    profile: &ConnectionProfile,
    wire_id: u64,
    default_port: Option<i64>,
) -> Result<Value, String> {
    let database = trimmed_nonempty(profile.database_name.as_deref()).unwrap_or("default");
    let mut params = Map::new();
    params.insert("connectionId".into(), json!(wire_id));
    if let Some(user) = trimmed_nonempty(profile.username.as_deref()) {
        params.insert("user".into(), json!(user));
    }
    params.insert("database".into(), json!(database));

    let mut safe_mode: Option<Value> = None;
    if let Some(raw) = trimmed_nonempty(profile.driver_options.as_deref()) {
        let options: Value =
            serde_json::from_str(raw).map_err(|e| format!("driver_options: {e}"))?;
        match options {
            Value::Object(map) => {
                for (key, value) in map {
                    match key.as_str() {
                        "safeMode" | "safe_mode" => safe_mode = Some(value),
                        // sslMode never rides the connect params (Flutter
                        // removes it; the TLS decision is the connectionString
                        // scheme above).
                        "sslMode" => {}
                        _ => {
                            params.insert(key, value);
                        }
                    }
                }
            }
            other => {
                return Err(format!("driver_options must be a JSON object, got {other}"));
            }
        }
    }
    if let Some(sm) = safe_mode {
        params.insert("safeMode".into(), sm);
    }

    let host = trimmed_nonempty(profile.host.as_deref());
    match host {
        Some(host) => {
            // Flutter branches on the useSSL bool; a Querya profile carries
            // the canonical ssl_mode string — require/verify_* mean TLS.
            let tls = profile
                .ssl_mode
                .as_deref()
                .is_some_and(|m| m == "require" || m.starts_with("verify"));
            let scheme = if tls { "https" } else { "http" };
            // #2687: the port fallback was clickhouse-specific (8123) for
            // EVERY driver — a driver whose manifest declares no port and
            // whose profile carries none got clickhouse's. Keep 8123 as the
            // documented last resort but name it: the manifest's own
            // defaultPort is the per-driver fallback (already passed in),
            // so the bare literal only fires when the manifest declares
            // nothing at all.
            let port = profile.port.unwrap_or_else(|| default_port.unwrap_or(8123));
            // #2687: a database name with `/` `:` or spaces (legal in
            // ClickHouse) used to break the connectionString shape —
            // percent-encode the path segment (host is already scheme-safe).
            let encoded = url_encode_path_segment(database);
            params.insert(
                "connectionString".into(),
                json!(format!("{scheme}://{host}:{port}/{encoded}")),
            );
        }
        None => {
            if let Some(port) = profile.port.or(default_port) {
                params.insert("port".into(), json!(port));
            }
        }
    }
    Ok(Value::Object(params))
}

/// One live driver session — the registry keys by the Querya connection id.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverSession {
    pub connection_id: String,
    pub session_id: String,
    pub wire_id: u64,
    pub extension_id: String,
    pub driver_id: String,
    /// The `serverVersion` the driver reported on `db.connect`, when it did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
}

/// The UI's view of one connection's driver state.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverStatus {
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<DriverSession>,
}

pub struct DriverSessionManager {
    host: Arc<ExtensionHost>,
    sessions: Mutex<HashMap<String, LiveEntry>>,
    /// #2687: a process-global monotonic counter — the test_connection
    /// session-id nonce. A nanosecond timestamp can collide between two
    /// concurrent tests (already-AlreadyRunning on the second); the counter
    /// cannot, and the timestamp stays as the high-entropy prefix.
    test_nonce: std::sync::atomic::AtomicU64,
}

/// One registered session plus the recipe needed to RE-inject it (#2536):
/// the watchdog respawns a crashed child under the same session_id and
/// swaps the rpc in place, so the fresh child holds no injected
/// credentials and answers the old connectionId with a plain Rpc error —
/// an error shape the dead-window eviction (#2457) never sees. The
/// recorded `connected_respawns` counter (vs the host's live one) is how
/// `dispatch` notices the window and re-runs `inject_and_connect`.
#[derive(Clone)]
struct LiveEntry {
    session: DriverSession,
    profile: ConnectionProfile,
    password: Option<String>,
    default_port: Option<i64>,
    connected_respawns: u64,
}

impl DriverSessionManager {
    pub fn new(host: Arc<ExtensionHost>) -> Self {
        Self {
            host,
            sessions: Mutex::new(HashMap::new()),
            test_nonce: std::sync::atomic::AtomicU64::new(0),
        }
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, HashMap<String, LiveEntry>>, String> {
        self.sessions
            .lock()
            .map_err(|_| "driver session lock poisoned".to_owned())
    }

    /// The live session of a connection, if any.
    pub fn session(&self, connection_id: &str) -> Option<DriverSession> {
        self.lock().ok()?.get(connection_id).map(|e| e.session.clone())
    }

    /// Every live session — the status UI's list.
    pub fn sessions(&self) -> Vec<DriverSession> {
        self.lock()
            .map(|m| m.values().map(|e| e.session.clone()).collect())
            .unwrap_or_default()
    }

    /// #2396: liveness for the registry's tree cache — a driver
    /// connection's tree lives exactly as long as its session does; the
    /// dead-session eviction (#2375) makes this flip to false.
    ///
    /// #2687: the host's own `dead` flag is part of the answer — the
    /// watchdog flips it the moment the child dies, while the manager's
    /// entry only goes on the next dispatch eviction. Without this the
    /// manager map (and the tree cache) keeps serving from a corpse
    /// until a call happens to touch it.
    pub fn is_alive(&self, connection_id: &str) -> bool {
        let session_id = self
            .lock()
            .ok()
            .and_then(|m| m.get(connection_id).map(|e| e.session.session_id.clone()));
        let Some(session_id) = session_id else {
            return false;
        };
        // The host call is async — from this sync surface drive it on a
        // blocking-pool thread (same shape as runtime::block_on_handed_off).
        // The host is an Arc clone: the future owns it, no borrow escapes.
        let host = Arc::clone(&self.host);
        crate::connection::runtime::block_on_handed_off(async move {
            host.is_live(&session_id).await
        })
    }

    /// The serving driver id (#2396) — pinned at tree construction so the
    /// error mapping can name it even after an evict; `None` once gone.
    pub fn driver_of(&self, connection_id: &str) -> Option<String> {
        self.lock()
            .ok()?
            .get(connection_id)
            .map(|e| e.session.driver_id.clone())
    }

    /// #2807: the manifest family of a driver id — the contribution's
    /// `family` field (#2485's axis), `None` when the driver names none
    /// (the driver id IS its own family) or no installed extension
    /// contributes it.
    pub fn family_of_driver(&self, driver_id: &str) -> Option<String> {
        Self::resolve_driver(driver_id)
            .ok()
            .and_then(|(_, contribution)| contribution.family)
    }

    pub fn status(&self, connection_id: &str) -> DriverStatus {
        let session = self.session(connection_id);
        DriverStatus {
            connected: session.is_some(),
            session,
        }
    }

    /// Resolve the installed extension contributing `driver_id` — the
    /// registry scan's own shadowing rules apply (install over catalog).
    fn resolve_driver(
        driver_id: &str,
    ) -> Result<(InstalledExtension, ManifestDriverContribution), String> {
        let scan = registry::scan(env!("CARGO_PKG_VERSION"));
        for ext in &scan.installed {
            if ext.ext_type.as_deref() != Some(DRIVER_EXTENSION_TYPE) {
                continue;
            }
            if let Some(driver) = ext.drivers.iter().find(|d| d.driver_id == driver_id) {
                return Ok((ext.clone(), driver.clone()));
            }
        }
        Err(format!(
            "no installed extension contributes driver {driver_id:?} — install it \
             from the marketplace or drop it into the dev catalog"
        ))
    }

    /// `ensureConnected` parity: resolve → spawn → inject credentials →
    /// `db.connect`; a failed inject+connect tears the child down before
    /// rethrowing. An existing live session is returned untouched.
    pub async fn ensure_connected(
        &self,
        profile: &ConnectionProfile,
        password: Option<&str>,
    ) -> Result<DriverSession, String> {
        if let Some(existing) = self.session(&profile.id) {
            return Ok(existing);
        }
        let driver_id = match &profile.driver {
            DriverKind::Extension(id) => id.clone(),
            other => {
                return Err(format!(
                    "connection {:?} is backed by the built-in driver {other} — \
                     driver sessions serve extension drivers only",
                    profile.id
                ));
            }
        };
        let (extension, contribution) = Self::resolve_driver(&driver_id)?;
        let wire_id = wire_connection_id(&profile.id);
        let session_id = format!("driver-{}", profile.id);
        self.host
            .start(
                session_id.clone(),
                extension.executable.clone(),
                Vec::new(),
                json!({ "pluginId": extension.id }),
            )
            .await
            .map_err(|e| e.to_string())?;
        // #2536 review: read the respawn counter HERE — before the
        // inject+connect sequence — so a respawn that lands mid-connect
        // still leaves the host counter strictly above the recorded one
        // and the next dispatch heals (a late read could record the bump
        // itself and miss the un-injected child).
        let connected_respawns = self.host.respawn_count(&session_id).await.unwrap_or(0);

        let connect_result = self
            .inject_and_connect(
                &session_id,
                wire_id,
                profile,
                password,
                contribution.default_port,
            )
            .await;
        let connect_result = match connect_result {
            Ok(value) => value,
            Err(err) => {
                // ensureConnected parity: the child that failed to connect
                // is torn down, never left half-alive.
                let _ = self.host.stop(&session_id).await;
                return Err(err.to_string());
            }
        };
        let server_version = connect_result
            .get("serverVersion")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let session = DriverSession {
            connection_id: profile.id.clone(),
            session_id,
            wire_id,
            extension_id: extension.id,
            driver_id,
            server_version,
        };
        self.lock()?.insert(
            session.connection_id.clone(),
            LiveEntry {
                session: session.clone(),
                profile: profile.clone(),
                password: password.map(str::to_owned),
                default_port: contribution.default_port,
                connected_respawns,
            },
        );
        Ok(session)
    }

    /// `system.injectCredentials` + `db.connect` — the two calls
    /// `ensureConnected`'s `_injectAndConnect` makes, in that order.
    // #2536 review: the error stays TYPED — dispatch's heal path routes a
    // Crashed/UnknownSession answer through the same eviction gate the
    // call path uses, and a String would have hidden the variant.
    async fn inject_and_connect(
        &self,
        session_id: &str,
        wire_id: u64,
        profile: &ConnectionProfile,
        password: Option<&str>,
        default_port: Option<i64>,
    ) -> Result<Value, ExtHostError> {
        let mut credentials = json!({ "connectionId": wire_id });
        if let Some(pw) = trimmed_nonempty(password) {
            credentials["password"] = json!(pw);
        }
        self.host
            .call(session_id, "system.injectCredentials", Some(credentials))
            .await?;
        let params = build_connect_params(profile, wire_id, default_port)
            .map_err(|message| ExtHostError::Protocol { message })?;
        self.host
            .call(session_id, "db.connect", Some(params))
            .await
    }

    /// #2457/#2536: the single eviction gate — a DEAD answer (the child
    /// crashed, or the session is gone) drops the manager's entry and
    /// stops the host in lockstep: the watchdog may have respawned the
    /// child under the SAME session_id, and a live host entry would make
    /// the next `ensure_connected` collide with AlreadyRunning instead of
    /// reconnecting.
    async fn evict(&self, connection_id: &str, session_id: &str, err: &ExtHostError) -> String {
        if let Ok(mut guard) = self.lock() {
            guard.remove(connection_id);
        }
        let _ = self.host.stop(session_id).await;
        format!("the driver session died: {err}")
    }

    /// One method round-trip through the connection's session — every typed
    /// call funnels through here, so the dead-child eviction lives in one
    /// place: a Crashed/UnknownSession answer drops the stale entry and the
    /// next `ensure_connected` re-opens it (the dead-driver error state).
    /// The generic escape hatch — the typed methods above cover the
    /// 16-method profile; this serves whatever the wire adds first (the
    /// tester's probes, an extension's own method) without a Rust change.
    pub async fn call(
        &self,
        connection_id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        self.dispatch(connection_id, method, params).await
    }

    async fn dispatch(
        &self,
        connection_id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let entry = self
            .lock()?
            .get(connection_id)
            .cloned()
            .ok_or_else(|| format!("no live driver session for connection {connection_id:?}"))?;
        // #2536: the post-respawn window — the watchdog respawned the
        // child under the SAME session_id and swapped the rpc, so the
        // live child never received injectCredentials/db.connect and the
        // driver answers the old connectionId with a plain Rpc error
        // (neither Crashed nor UnknownSession — the eviction below never
        // sees it, and ensure_connected kept returning the stale
        // session). Heal BEFORE the call: re-run inject+connect against
        // the respawned child, once.
        if let Some(respawns) = self.host.respawn_count(&entry.session.session_id).await {
            // `>` — the recorded counter is the connect-time snapshot; a
            // live counter can only move up for this session_id.
            if respawns > entry.connected_respawns {
                if let Err(err) = self
                    .inject_and_connect(
                        &entry.session.session_id,
                        entry.session.wire_id,
                        &entry.profile,
                        entry.password.as_deref(),
                        entry.default_port,
                    )
                    .await
                {
                    // #2536 review: a DEAD heal takes the same eviction
                    // gate as a dead call — the session is gone, not
                    // merely un-connected.
                    return Err(match &err {
                        ExtHostError::Crashed { .. } | ExtHostError::UnknownSession { .. } => {
                            self.evict(connection_id, &entry.session.session_id, &err).await
                        }
                        other => other.to_string(),
                    });
                }
                if let Some(live) = self.lock()?.get_mut(connection_id) {
                    live.connected_respawns = respawns;
                }
            }
        }
        match self
            .host
            .call(&entry.session.session_id, method, Some(params))
            .await
        {
            Ok(value) => Ok(value),
            Err(err @ (ExtHostError::Crashed { .. } | ExtHostError::UnknownSession { .. })) => {
                Err(self.evict(connection_id, &entry.session.session_id, &err).await)
            }
            Err(err) => Err(err.to_string()),
        }
    }

    fn wire(&self, connection_id: &str) -> Result<u64, String> {
        self.session(connection_id)
            .map(|s| s.wire_id)
            .ok_or_else(|| format!("no live driver session for connection {connection_id:?}"))
    }

    /// `db.getSchemaTree` — the tree surface's root call.
    pub async fn get_schema_tree(&self, connection_id: &str) -> Result<Value, String> {
        self.dispatch(
            connection_id,
            "db.getSchemaTree",
            json!({ "connectionId": self.wire(connection_id)? }),
        )
        .await
    }

    /// `db.expandTreeNode` — one tree node's children.
    pub async fn expand_tree_node(
        &self,
        connection_id: &str,
        node_id: &str,
    ) -> Result<Value, String> {
        self.dispatch(
            connection_id,
            "db.expandTreeNode",
            json!({ "connectionId": self.wire(connection_id)?, "nodeId": node_id }),
        )
        .await
    }

    /// `db.getCapabilities` — RECOMMENDED: the TS layer decides the fallback.
    pub async fn get_capabilities(&self, connection_id: &str) -> Result<Value, String> {
        self.dispatch(
            connection_id,
            "db.getCapabilities",
            json!({ "connectionId": self.wire(connection_id)? }),
        )
        .await
    }

    /// `db.getServerStats` — RECOMMENDED: the TS layer decides the fallback.
    pub async fn get_server_stats(&self, connection_id: &str) -> Result<Value, String> {
        self.dispatch(
            connection_id,
            "db.getServerStats",
            json!({ "connectionId": self.wire(connection_id)? }),
        )
        .await
    }

    /// `db.getObjectMetadata` — RECOMMENDED: the TS layer decides the fallback.
    pub async fn get_object_metadata(
        &self,
        connection_id: &str,
        node_id: &str,
        node_type: &str,
    ) -> Result<Value, String> {
        self.dispatch(
            connection_id,
            "db.getObjectMetadata",
            json!({
                "connectionId": self.wire(connection_id)?,
                "nodeId": node_id,
                "nodeType": node_type,
            }),
        )
        .await
    }

    /// `db.getTableSchema` — the detail view's column source.
    pub async fn get_table_schema(
        &self,
        connection_id: &str,
        database: &str,
        schema: Option<&str>,
        table_name: &str,
    ) -> Result<Value, String> {
        let mut params = json!({
            "connectionId": self.wire(connection_id)?,
            "database": database,
            "tableName": table_name,
        });
        if let Some(schema) = trimmed_nonempty(schema) {
            params["schema"] = json!(schema);
        }
        self.dispatch(connection_id, "db.getTableSchema", params)
            .await
    }

    /// `commands.execute` — the palette command path (#2379 consumes it).
    pub async fn execute_command(
        &self,
        connection_id: &str,
        command_id: &str,
        database: Option<&str>,
        table: Option<&str>,
    ) -> Result<Value, String> {
        let mut params = json!({
            "commandId": command_id,
            "connectionId": self.wire(connection_id)?,
        });
        if let Some(database) = trimmed_nonempty(database) {
            params["database"] = json!(database);
        }
        if let Some(table) = trimmed_nonempty(table) {
            params["table"] = json!(table);
        }
        self.dispatch(connection_id, "commands.execute", params)
            .await
    }

    /// `disconnect` — the Flutter teardown: `db.disconnect` errors are
    /// logged, never thrown, and the child shuts down either way.
    pub async fn disconnect(&self, connection_id: &str) -> Result<(), String> {
        let entry = self.lock()?.remove(connection_id);
        let Some(entry) = entry else {
            return Ok(()); // nothing live — nothing to do (Flutter parity).
        };
        let session = entry.session;
        let _ = self
            .host
            .call(
                &session.session_id,
                "db.disconnect",
                Some(json!({ "connectionId": session.wire_id })),
            )
            .await;
        let _ = self.host.stop(&session.session_id).await;
        Ok(())
    }

    /// The ephemeral `testConnection` parity: spawn, inject, connect, read
    /// `serverVersion`, tear down. The session is NEVER registered — the
    /// connection's own state is untouched.
    pub async fn test_connection(
        &self,
        profile: &ConnectionProfile,
        password: Option<&str>,
    ) -> Result<Option<String>, String> {
        let driver_id = match &profile.driver {
            DriverKind::Extension(id) => id.clone(),
            other => {
                return Err(format!(
                    "connection {:?} is backed by the built-in driver {other}",
                    profile.id
                ));
            }
        };
        let (extension, contribution) = Self::resolve_driver(&driver_id)?;
        let wire_id = wire_connection_id(&profile.id);
        // A unique session id per attempt (#2687): the nanosecond nonce can
        // collide between two concurrent tests — the process-global counter
        // rides alongside it, so the id is unique even under a clock tick.
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let counter = self
            .test_nonce
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let session_id = format!("driver-test-{}-{nonce}-{counter}", profile.id);
        self.host
            .start(
                session_id.clone(),
                extension.executable.clone(),
                Vec::new(),
                json!({ "pluginId": extension.id }),
            )
            .await
            .map_err(|e| e.to_string())?;
        let outcome = self
            .inject_and_connect(
                &session_id,
                wire_id,
                profile,
                password,
                contribution.default_port,
            )
            .await;
        let version = match &outcome {
            Ok(value) => value
                .get("serverVersion")
                .and_then(Value::as_str)
                .map(str::to_owned),
            Err(_) => None,
        };
        // Teardown swallows — a failed test still tears the child down.
        let _ = self
            .host
            .call(
                &session_id,
                "db.disconnect",
                Some(json!({ "connectionId": wire_id })),
            )
            .await;
        let _ = self.host.stop(&session_id).await;
        outcome.map_err(|e| e.to_string())?;
        Ok(version)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::extensions::marketplace;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn profile(id: &str, driver: DriverKind) -> ConnectionProfile {
        let mut p = ConnectionProfile::new_sqlite("t", "/tmp/querya-test.db");
        p.id = id.to_owned();
        p.driver = driver;
        p
    }

    fn temp_root(prefix: &str) -> PathBuf2 {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let pid = std::process::id();
        std::env::temp_dir().join(format!("querya_{prefix}_{pid}_{nanos}"))
    }
    type PathBuf2 = std::path::PathBuf;

    // ---- the wire id ----

    #[test]
    fn the_wire_id_is_stable_and_distinct() {
        // Stable across calls — every method of a session must send the
        // same connectionId (the drivers key their pools on it).
        assert_eq!(wire_connection_id("conn-1"), wire_connection_id("conn-1"));
        // Distinct ids overwhelmingly get distinct wires (FNV-1a 64).
        assert_ne!(wire_connection_id("conn-1"), wire_connection_id("conn-2"));
        assert_ne!(wire_connection_id(""), wire_connection_id("conn-1"));
    }

    // ---- build_connect_params: the Flutter port ----

    #[test]
    fn a_hosted_connection_builds_the_connection_string() {
        let mut p = profile("c1", DriverKind::Extension("clickhouse".into()));
        p.host = Some("ch.example".into());
        p.port = Some(8123);
        let params = build_connect_params(&p, 42, None).unwrap();
        assert_eq!(params["connectionId"], serde_json::json!(42));
        // No database name → the flutter "default".
        assert_eq!(
            params["connectionString"],
            serde_json::json!("http://ch.example:8123/default")
        );
        // #2687: a legal `/`/space database name is percent-encoded into
        // the path segment, never breaks the connectionString shape.
        let mut p2 = profile("c1b", DriverKind::Extension("clickhouse".into()));
        p2.host = Some("ch.example".into());
        p2.port = Some(8123);
        p2.database_name = Some("my db/v1".into());
        let params = build_connect_params(&p2, 43, None).unwrap();
        assert_eq!(
            params["connectionString"],
            serde_json::json!("http://ch.example:8123/my%20db%2Fv1")
        );
    }

    #[test]
    fn the_database_and_tls_mode_shape_the_connection_string() {
        let mut p = profile("c2", DriverKind::Extension("clickhouse".into()));
        p.host = Some("ch.example".into());
        p.port = Some(8443);
        p.database_name = Some("analytics".into());
        p.ssl_mode = Some("require".into());
        let params = build_connect_params(&p, 43, None).unwrap();
        assert_eq!(
            params["connectionString"],
            serde_json::json!("https://ch.example:8443/analytics")
        );
        // verify_* means TLS too; a bare "prefer"/"disable" does not.
        let mut v = p.clone();
        v.ssl_mode = Some("verify_full".into());
        // ConnectionProfile has no Clone derive-free path — rebuild:
        let mut v2 = profile("c2", DriverKind::Extension("clickhouse".into()));
        v2.host = p.host.clone();
        v2.port = p.port;
        v2.database_name = p.database_name.clone();
        v2.ssl_mode = Some("verify-full".into());
        let params = build_connect_params(&v2, 43, None).unwrap();
        assert!(params["connectionString"]
            .as_str()
            .unwrap()
            .starts_with("https://"));
        let mut p2 = profile("c3", DriverKind::Extension("clickhouse".into()));
        p2.host = Some("ch.example".into());
        p2.port = Some(8123);
        p2.ssl_mode = Some("disable".into());
        let params = build_connect_params(&p2, 44, None).unwrap();
        assert!(params["connectionString"]
            .as_str()
            .unwrap()
            .starts_with("http://"));
        let _ = v;
    }

    #[test]
    fn the_options_bag_lifts_safe_mode_and_drops_ssl_mode() {
        let mut p = profile("c4", DriverKind::Extension("clickhouse".into()));
        p.host = Some("ch.example".into());
        p.port = Some(8123);
        p.username = Some("analyst".into());
        p.driver_options = Some(r#"{"safeMode":true,"sslMode":"require","maxRows":500}"#.into());
        let params = build_connect_params(&p, 45, None).unwrap();
        // safeMode rides its OWN param (the flutter lift), sslMode never
        // rides, everything else passes through.
        assert_eq!(params["safeMode"], serde_json::json!(true));
        assert!(params.get("sslMode").is_none());
        assert_eq!(params["maxRows"], serde_json::json!(500));
        assert_eq!(params["user"], serde_json::json!("analyst"));
        // A malformed bag is an error, not a silent drop.
        let mut bad = profile("c5", DriverKind::Extension("clickhouse".into()));
        bad.driver_options = Some("not json".into());
        assert!(build_connect_params(&bad, 46, None).is_err());
    }

    #[test]
    fn a_bare_connection_falls_back_to_the_contributed_port() {
        let p = profile("c6", DriverKind::Extension("clickhouse".into()));
        // No port anywhere → the contribution's default (clickhouse: 8123).
        let params = build_connect_params(&p, 47, Some(8123)).unwrap();
        assert_eq!(params["port"], serde_json::json!(8123));
        // A profile port wins over the contribution default.
        let mut p2 = profile("c7", DriverKind::Extension("clickhouse".into()));
        p2.port = Some(9440);
        let params = build_connect_params(&p2, 48, Some(8123)).unwrap();
        assert_eq!(params["port"], serde_json::json!(9440));
    }

    // ---- driver resolution against the registry ----

    #[test]
    fn resolve_driver_names_the_extension_and_the_contribution() {
        let root = temp_root("resolve");
        let ext_dir = root.join("clickhouse-driver");
        std::fs::create_dir_all(&ext_dir).unwrap();
        std::fs::write(
            ext_dir.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"queryahub.clickhouse-driver","name":"ClickHouse","version":"1.0.3","type":"database_driver","main":"bin/clickhouse_rpc_server","contributions":{"drivers":[{"driverId":"clickhouse","displayName":"ClickHouse","defaultPort":8123}]}}"#,
        )
        .unwrap();
        std::fs::create_dir_all(ext_dir.join("bin")).unwrap();
        std::fs::write(ext_dir.join("bin").join("clickhouse_rpc_server"), "x").unwrap();

        std::env::set_var("QUERYA_EXTENSIONS_DIR", &root);
        // The scan also sees the dev catalog — fine: resolution picks the
        // driver-bearing extension either way.
        let (ext, contribution) =
            DriverSessionManager::resolve_driver("clickhouse").expect("the temp install resolves");
        assert_eq!(ext.id, "queryahub.clickhouse-driver");
        assert_eq!(contribution.driver_id, "clickhouse");
        assert_eq!(contribution.default_port, Some(8123));
        std::env::remove_var("QUERYA_EXTENSIONS_DIR");

        // (The env var is process-global; the live test below re-sets it
        // around its own scan. Here we also pin the failure shape.)
        let unknown = DriverSessionManager::resolve_driver("nope");
        assert!(unknown.is_err());
        let err = unknown.unwrap_err();
        assert!(
            err.contains("nope") && err.contains("no installed extension"),
            "{err}"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// #2807: the manifest family axis resolves through the runtime —
    /// `family_of_driver` names the contribution's `family` when the
    /// manifest does (the #2485 axis), `None` when it does not (the
    /// driver id IS its own family) or when nothing contributes it.
    #[test]
    fn the_manifest_family_axis_resolves_through_the_runtime() {
        let root = temp_root("family-axis");
        let ext_dir = root.join("tidb-driver");
        std::fs::create_dir_all(&ext_dir).unwrap();
        std::fs::write(
            ext_dir.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"querya.tidb-driver","name":"TiDB","version":"1.0.0","type":"database_driver","main":"bin/tidb_rpc_server","contributions":{"drivers":[{"driverId":"tidb","family":"mysql"},{"driverId":"bare"}]}}"#,
        )
        .unwrap();
        std::fs::create_dir_all(ext_dir.join("bin")).unwrap();
        std::fs::write(ext_dir.join("bin").join("tidb_rpc_server"), "x").unwrap();

        std::env::set_var("QUERYA_EXTENSIONS_DIR", &root);
        let manager = DriverSessionManager::new(Arc::new(ExtensionHost::new()));
        assert_eq!(
            manager.family_of_driver("tidb").as_deref(),
            Some("mysql"),
            "the manifest family rides the axis"
        );
        assert_eq!(manager.family_of_driver("bare"), None);
        assert_eq!(manager.family_of_driver("nope"), None);
        std::env::remove_var("QUERYA_EXTENSIONS_DIR");
        let _ = std::fs::remove_dir_all(&root);
    }

    // ---- session lifecycle shapes ----

    #[test]
    fn a_built_in_driver_refuses_a_session() {
        let manager = DriverSessionManager::new(Arc::new(ExtensionHost::new()));
        let p = profile("builtin", DriverKind::Postgres);
        // ensure_connected is async — pin the sync half (status/disconnect).
        let status = manager.status("builtin");
        assert!(!status.connected);
        assert!(status.session.is_none());
        // The built-in refusal surfaces through the async entry point;
        // the shape check below runs in the tokio test.
        assert_eq!(p.driver, DriverKind::Postgres);
    }

    /// #2687: the host's `dead` flag flips the moment the watchdog reaps a
    /// crashed child — `is_alive` must report false WITHOUT waiting for a
    /// dispatch eviction, so the tree cache stops serving from the corpse.
    #[tokio::test]
    async fn is_alive_follows_the_host_dead_flag() {
        let host = Arc::new(ExtensionHost::new());
        let manager = DriverSessionManager::new(Arc::clone(&host));
        // Register a fake live entry (no child needed): the map says
        // alive, and so does is_alive while the host entry is live.
        let p = profile("alive-probe", DriverKind::Extension("clickhouse".into()));
        let session = DriverSession {
            connection_id: "alive-probe".into(),
            session_id: "probe-session".into(),
            wire_id: 7,
            extension_id: "queryahub.clickhouse-driver".into(),
            driver_id: "clickhouse".into(),
            server_version: None,
        };
        manager.lock().unwrap().insert(
            "alive-probe".into(),
            LiveEntry {
                session: session.clone(),
                profile: p,
                password: None,
                default_port: None,
                connected_respawns: 0,
            },
        );
        // The host has no session named "probe-session" yet → dead.
        assert!(
            !manager.is_alive("alive-probe"),
            "a missing host session is not alive"
        );
        // Seed a LIVE host session under that id, then flip it dead.
        host.start(
            "probe-session".into(),
            sidecar_for_tests(),
            Vec::new(),
            json!({ "pluginId": "querya.ext-echo" }),
        )
        .await
        .expect("start probe child");
        assert!(manager.is_alive("alive-probe"));
        // A dead entry (the watchdog reaped the child) is not alive.
        host.mark_dead("probe-session").await;
        assert!(!manager.is_alive("alive-probe"), "a dead child is not alive");
        // And a missing map entry is never alive.
        assert!(!manager.is_alive("never-registered"));
        let _ = host.stop("probe-session").await;
    }

    fn sidecar_for_tests() -> std::path::PathBuf {
        let name = format!("querya-ext-echo{}", std::env::consts::EXE_SUFFIX);
        crate::extensions::paths::sidecar_executable(&name)
            .expect("echo sidecar — tauri-ci builds the package's bins before cargo test")
    }

    #[tokio::test]
    async fn lifecycle_shapes_without_a_driver() {
        let manager = DriverSessionManager::new(Arc::new(ExtensionHost::new()));
        // ensure_connected on a built-in: a clear refusal, not a spawn.
        let p = profile("builtin", DriverKind::Postgres);
        let err = manager.ensure_connected(&p, None).await.unwrap_err();
        assert!(err.contains("built-in driver"), "{err}");
        // A disconnect with nothing live is a no-op (flutter parity).
        manager.disconnect("never-opened").await.unwrap();
        // A call with nothing live reports the missing session.
        let err = manager
            .call("never-opened", "db.query", json!({}))
            .await
            .unwrap_err();
        assert!(err.contains("no live driver session"), "{err}");
    }

    // ---- the live wire (CI: the clickhouse container) ----

    #[tokio::test]
    async fn the_clickhouse_driver_speaks_the_wire_protocol() {
        if std::env::var_os("QUERYA_SKIP_CLICKHOUSE").is_some() {
            return;
        }
        let host = std::env::var("QUERYA_CLICKHOUSE_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port: u16 = std::env::var("QUERYA_CLICKHOUSE_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(8123);
        // Probe the container BEFORE the marketplace download.
        if std::net::TcpStream::connect((host.as_str(), port)).is_err() {
            eprintln!("skipping: no clickhouse on {host}:{port}");
            return;
        }
        let root = temp_root("driver-live");
        let client = reqwest::Client::new();
        let ext = marketplace::install_from_marketplace(
            &client,
            "queryahub.clickhouse-driver",
            marketplace::DEFAULT_INDEX_URL,
            &root,
            env!("CARGO_PKG_VERSION"),
            None,
        )
        .await;
        let Ok(ext) = ext else {
            eprintln!("skipping: marketplace install failed: {ext:?}");
            return;
        };
        assert_eq!(ext.id, "queryahub.clickhouse-driver");

        // Discovery points at the temp install root for this scan.
        std::env::set_var("QUERYA_EXTENSIONS_DIR", &root);
        let mut p = profile(
            "clickhouse-live",
            DriverKind::Extension("clickhouse".into()),
        );
        p.host = Some(host.clone());
        p.port = Some(port as i64);
        p.username =
            Some(std::env::var("QUERYA_CLICKHOUSE_USER").unwrap_or_else(|_| "querya".into()));
        // The container ships a password (querya/querya by default) —
        // injectCredentials carries it exactly like the connect flow.
        let password =
            Some(std::env::var("QUERYA_CLICKHOUSE_PASSWORD").unwrap_or_else(|_| "querya".into()));

        let manager = DriverSessionManager::new(Arc::new(ExtensionHost::new()));
        let session = manager
            .ensure_connected(&p, password.as_deref())
            .await
            .expect("ensure_connected against a live clickhouse");
        assert_eq!(session.wire_id, wire_connection_id("clickhouse-live"));
        assert_eq!(session.driver_id, "clickhouse");
        assert_eq!(session.extension_id, "queryahub.clickhouse-driver");
        assert!(
            session.server_version.is_some(),
            "db.connect carries serverVersion: {:?}",
            session.server_version
        );

        // The required surface: db.query answers, the tree root loads.
        let wire = wire_connection_id("clickhouse-live");
        let result = manager
            .call(
                "clickhouse-live",
                "db.query",
                json!({ "connectionId": wire, "sql": "SELECT 1", "limit": 10 }),
            )
            .await
            .expect("db.query");
        assert!(result.is_object(), "db.query answers an object: {result}");
        // RECOMMENDED methods: strict here, the TS layer owns the fallback
        // — but a real driver answers them, so pin that.
        assert!(manager.get_capabilities("clickhouse-live").await.is_ok());

        // The schema surface: tree root → expand → object metadata.
        let tree = manager
            .get_schema_tree("clickhouse-live")
            .await
            .expect("db.getSchemaTree");
        let nodes = tree["nodes"].as_array().expect("tree nodes");
        assert!(!nodes.is_empty(), "a live server has databases: {tree}");
        let first_node = nodes[0]["id"].as_str().expect("node id");
        let expanded = manager
            .expand_tree_node("clickhouse-live", first_node)
            .await
            .expect("db.expandTreeNode");
        assert!(expanded["nodes"].is_array());
        let stats = manager
            .get_server_stats("clickhouse-live")
            .await
            .expect("db.getServerStats");
        assert!(stats.is_object());
        // Object metadata on the tree root — with the node's OWN type when
        // the driver reports one (the shape is driver-defined).
        let node_type = nodes[0]["type"].as_str().unwrap_or("database");
        let metadata = manager
            .get_object_metadata("clickhouse-live", first_node, node_type)
            .await;
        assert!(metadata.is_ok(), "db.getObjectMetadata: {metadata:?}");

        // The command surface: a table, then the driver's own palette
        // command against it (commands.execute).
        manager
            .call(
                "clickhouse-live",
                "db.query",
                json!({
                    "connectionId": wire,
                    "sql": "CREATE TABLE IF NOT EXISTS default.querya_driver_test (x UInt64) ENGINE = MergeTree ORDER BY x",
                }),
            )
            .await
            .expect("CREATE TABLE");
        let command = manager
            .execute_command(
                "clickhouse-live",
                "clickhouse.optimizeFinal",
                Some("default"),
                Some("querya_driver_test"),
            )
            .await;
        assert!(command.is_ok(), "commands.execute: {command:?}");

        // A cancelled probe: the round-trip completes — KILL QUERY on an
        // idle connection trips the driver's own HTTP plumbing
        // (HTTP_LENGTH_REQUIRED on 24.8), so the probe pins the wire, not
        // the driver's quirk. The UI layer owns the fallback either way.
        let _cancel = manager
            .call(
                "clickhouse-live",
                "db.cancelQuery",
                json!({ "connectionId": wire, "queryId": "querya-cancel-probe" }),
            )
            .await;

        // getTableSchema/mutate are RECOMMENDED — this driver does not
        // serve them (its schema surface is getObjectDDL), so the error IS
        // the answer: the UI layer owns the fallback (flutter parity).
        let table_schema = manager
            .get_table_schema("clickhouse-live", "default", None, "querya_driver_test")
            .await;
        assert!(
            table_schema.is_err(),
            "the clickhouse driver has no db.getTableSchema"
        );
        let _ = manager
            .call(
                "clickhouse-live",
                "db.query",
                json!({ "connectionId": wire, "sql": "DROP TABLE IF EXISTS default.querya_driver_test" }),
            )
            .await;

        // ensureConnected is idempotent: the SAME session comes back.
        let again = manager.ensure_connected(&p, None).await.unwrap();
        assert_eq!(again.session_id, session.session_id);

        // Teardown: the status flips, the child stops.
        assert!(manager.status("clickhouse-live").connected);
        manager.disconnect("clickhouse-live").await.unwrap();
        assert!(!manager.status("clickhouse-live").connected);
        assert!(manager.sessions().is_empty());

        std::env::remove_var("QUERYA_EXTENSIONS_DIR");
        let _ = std::fs::remove_dir_all(&root);
    }
}
