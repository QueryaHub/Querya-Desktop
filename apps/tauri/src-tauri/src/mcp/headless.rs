//! Env-gated MCP auto-start for headless L2 runs (#2372).
//!
//! The Tauri twin of Flutter's `McpServerController.startIfEnabled` without
//! the settings page: `QUERYA_HEADLESS_MCP=1` (set by
//! `scripts/dev/tauri_headless_mcp_check.sh`) starts the in-process MCP host
//! during tauri setup — the endpoint file is written before any client
//! connects — and connects the shared fixture connections, so a client can
//! read them through the `querya-mcp` shim. A normal startup never calls
//! this: the env gate is unset there.

use super::host::{McpController, McpError, McpStatus};
use crate::connection::{ConnectionConfig, ConnectionManager, ConnectionRegistry, DriverKind};
use crate::profiles::ProfileStore;
use std::path::PathBuf;

/// The env gate: exactly `QUERYA_HEADLESS_MCP=1` auto-starts the host.
pub fn enabled() -> bool {
    std::env::var("QUERYA_HEADLESS_MCP").as_deref() == Ok("1")
}

/// `app_settings` key holding the shared-connection id list — the GUI
/// writes it from the `mcpSharedIds` preference (#2039). A JSON list; ids
/// may be strings or numbers (Flutter's LocalDb stores integers).
use crate::profiles::SHARED_KEY;

/// The shared ids, or none: a profile DB without the `app_settings` table
/// (the fixture seed creates it; the app's migrations do not) shares nothing.
fn shared_ids(store: &ProfileStore) -> Vec<String> {
    let Ok(Some(raw)) = store.app_setting(SHARED_KEY) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    let Some(items) = value.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|v| {
            v.as_str()
                .map(str::to_owned)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
                .or_else(|| {
                    // #2731: a float or a >i64::MAX number drops — log it,
                    // the connection would otherwise silently never go live.
                    eprintln!("headless mcp: unsupported shared connection id {v}");
                    None
                })
        })
        .collect()
}

/// Connect the shared SQLite profiles as live registry sessions, then start
/// the host — which binds the loopback and writes the endpoint file
/// (`$QUERYA_MCP_ENDPOINT` or [`McpEndpoint::default_path()`]) before any
/// client connects. Returns the host's status.
///
/// Best-effort per connection: a shared profile that is gone, not SQLite,
/// or whose file is missing is skipped (logged), not fatal — the headless
/// check fails on the client side when the data it expects is not there.
/// Only the SQLite profiles connect: the MCP read path and the L2 fixture
/// are SQLite-only, and pg/mysql secrets ride the keyring this hook avoids.
pub fn auto_start(
    registry: &ConnectionRegistry,
    controller: &McpController,
    store: &ProfileStore,
    endpoint: Option<PathBuf>,
) -> Result<McpStatus, McpError> {
    for id in shared_ids(store) {
        let profile = match store.get(&id) {
            Ok(Some(profile)) => profile,
            _ => continue,
        };
        if profile.driver != DriverKind::Sqlite {
            continue;
        }
        let Some(path) = profile.path.filter(|p| PathBuf::from(p).is_file()) else {
            eprintln!("headless mcp: shared connection {id} has no database file");
            continue;
        };
        // Read-only: the MCP sessions are readers (audit C1 semantics);
        // run_query gates the SQL again on top.
        if registry
            .connect(ConnectionConfig::Sqlite {
                path,
                id: Some(id.clone()),
                read_only: true,
            })
            .is_err()
        {
            eprintln!("headless mcp: shared connection {id} did not connect");
        }
    }
    crate::connection::runtime::block_on(controller.start_async(endpoint))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::endpoint::McpEndpoint;
    use crate::profiles::ConnectionProfile;

    /// The auto-start hook: the seeded shared connection becomes a live
    /// session, the unshared one stays out, and the endpoint file lands at
    /// the requested path before any client connects (#2372).
    #[test]
    fn auto_start_connects_shared_and_writes_endpoint() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            eprintln!("skip headless auto-start test (QUERYA_SKIP_MCP)");
            return;
        }

        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-headless-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("fixture.db");
        let store_path = dir.join("querya.db");
        let ep_path = dir.join("mcp-endpoint.json");

        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY);")
                .unwrap();
        }

        let store = ProfileStore::open(&store_path).unwrap();
        for (id, name) in [("101", "mcp-fixture"), ("102", "not-shared")] {
            let mut profile =
                ConnectionProfile::new_sqlite(name, db_path.to_string_lossy().into_owned());
            profile.id = id.into();
            store.upsert(&profile).unwrap();
        }
        // The fixture seed's app_settings keys (the app's own migrations do
        // not create the table): only 101 is shared. A second connection to
        // the WAL database stands in for the seed's `sqlite3 <seed.sql`.
        rusqlite::Connection::open(&store_path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
                 INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mcp_server_enabled', 'true');
                 INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mcp_read_connection_ids', '[\"101\"]');",
            )
            .unwrap();

        let registry = std::sync::Arc::new(ConnectionRegistry::new());
        let controller = McpController::new(std::sync::Arc::clone(&registry));

        let status =
            auto_start(&registry, &controller, &store, Some(ep_path.clone())).expect("auto-start");
        let McpStatus::Running {
            port,
            endpoint_path,
            ..
        } = status
        else {
            panic!("expected a running host");
        };
        assert_eq!(endpoint_path, ep_path.display().to_string());

        // The endpoint file is written and matches the live host.
        let endpoint = McpEndpoint::read(&ep_path).unwrap().expect("endpoint file");
        assert_eq!(endpoint.port, port);
        assert_eq!(endpoint.pid, std::process::id());

        // Only the shared connection is live; the unshared one is not.
        let sessions: Vec<String> = registry
            .list_sessions()
            .unwrap()
            .into_iter()
            .map(|(id, _)| id.as_str().to_owned())
            .collect();
        assert_eq!(sessions, vec!["101".to_string()]);

        crate::connection::runtime::block_on(async {
            let stopped = controller.stop_async().await.expect("stop");
            assert!(matches!(stopped, McpStatus::Stopped { .. }));
        });
        assert!(McpEndpoint::read(&ep_path).unwrap().is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// No `app_settings` table (a fresh profile DB): nothing connects, but
    /// the host still starts — the hook is best-effort by design.
    #[test]
    fn auto_start_without_app_settings_starts_empty() {
        if std::env::var_os("QUERYA_SKIP_MCP").is_some() {
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-headless-empty-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = ProfileStore::open(dir.join("querya.db")).unwrap();
        let registry = std::sync::Arc::new(ConnectionRegistry::new());
        let controller = McpController::new(std::sync::Arc::clone(&registry));
        let ep_path = dir.join("mcp-endpoint.json");

        let status =
            auto_start(&registry, &controller, &store, Some(ep_path.clone())).expect("auto-start");
        assert!(matches!(status, McpStatus::Running { .. }));
        assert!(McpEndpoint::read(&ep_path).unwrap().is_some());
        assert!(registry.list_sessions().unwrap().is_empty());

        crate::connection::runtime::block_on(async {
            let _ = controller.stop_async().await;
        });
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2731: the id parser takes strings and integers; a float or a
    /// number past i64::MAX drops WITH A LOG (the eprintln rides the test
    /// output) — the connection never goes live silently.
    #[test]
    fn shared_ids_log_the_dropped_ids() {
        let dir = std::env::temp_dir().join(format!(
            "querya-mcp-shared-ids-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store_path = dir.join("querya.db");
        let store = ProfileStore::open(&store_path).unwrap();
        // The fixture seed's app_settings table (the app's migrations do
        // not create it) — a mixed id list rides it.
        rusqlite::Connection::open(&store_path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
                 INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mcp_read_connection_ids', '[\"101\", 102, 1.5, 99999999999999999999999, true]');",
            )
            .unwrap();
        assert_eq!(
            shared_ids(&store),
            vec!["101".to_owned(), "102".to_owned()]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
