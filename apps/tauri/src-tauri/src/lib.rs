mod commands;
mod connection;
pub mod extensions;
pub mod mcp;
mod portable;
mod profiles;
mod querya_log;
mod secrets;
mod ssh_tunnel;
mod staging;
#[cfg(test)]
mod test_runtime;
pub mod themes;
mod updates;

pub use connection::{
    ColumnMeta, ConnectionConfig, ConnectionError, ConnectionId, ConnectionManager,
    ConnectionRegistry, DriverKind, ErdColumn, ErdRelation, ErdSchema, ErdTable, MongoFindResult,
    ObjectTreeProvider, PostgresObjectDetail, QueryEvent, RedisKeyMeta, RedisKeyView,
    RedisScanPage, RelationRowCount, SchemaObject, SchemaObjectKind, SqlObjectKind, SqlObjectNode,
    SqliteOverview, TableSchema,
};
pub use extensions::{
    ConsentState, DriverSession, DriverSessionManager, DriverStatus, ExtHostError, ExtensionHost,
    ExtensionSessionInfo, ExtensionStopOutcome, SandboxConsent,
};
pub use mcp::{McpController, McpError, McpStatus};
pub use profiles::{ConnectionProfile, McpActivityEntry, ProfileStore, ProfileStoreError};
pub use secrets::{
    KeyringSecretStore, MemorySecretStore, SecretError, SecretStore, SharedSecretStore,
};
pub use ssh_tunnel::{SshTunnelError, SshTunnelInfo, SshTunnelOpenRequest, SshTunnelRegistry};
pub use staging::{
    apply_plan_mysql, apply_plan_postgres, apply_plan_sqlite, apply_staging_mysql,
    apply_staging_postgres, apply_staging_sqlite, generate_plan, ApplyError, ApplyResult,
    MutationType, SqlDialect, StagedCellStatus, StagedRowStatus, StagingBuffer, StagingColumnMeta,
    TableMutationPlan, TableMutationStatement, NULL_SENTINEL,
};

use commands::{
    db_apply_staging, db_cancel_query, db_describe_object, db_disconnect,
    db_erd_schema, db_execute_query, db_grid_schema, db_list_children, db_list_columns,
    db_mysql_object_detail, db_mysql_overview, db_object_ddl,
    db_postgres_object_detail, db_postgres_overview, db_preview_staging, db_sqlite_overview,
    db_table_row_counts, db_test_connection, erd_layout_read, erd_layout_write,
    ext_command_execute, ext_command_targets, ext_driver_capabilities,
    ext_driver_object_metadata, ext_driver_server_stats, ext_driver_start, ext_driver_stop,
    ext_extension_executable, ext_extensions_dir,
    ext_hello_panel_executable, ext_host_call, ext_host_consent_pending, ext_host_consent_settle,
    ext_host_request_consent, ext_host_start, ext_host_stderr_tail, ext_host_stop,
    ext_install_archive, ext_install_marketplace, ext_marketplace_list, ext_palette_commands,
    ext_registry_scan, ext_uninstall, folders_delete, folders_list, folders_upsert,
    history_clear, history_list, history_record, history_set_pinned,
    mcp_clear_activity, mcp_list_activity, mcp_regenerate, mcp_set_shared_ids,
    mcp_shim_executable, mcp_start, mcp_status, mcp_stop, mongo_collection_stats,
    mongo_count_documents, mongo_create_collection,
    mongo_create_index, mongo_delete_document, mongo_drop_collection, mongo_drop_index, mongo_find,
    mongo_insert_document, mongo_list_collections, mongo_list_databases, mongo_list_indexes,
    mongo_mql_execute, mongo_replace_document, profiles_backup_database,
    profiles_bastion_form, profiles_connect_mongo, profiles_connect_mysql,
    profiles_connect_postgres, profiles_connect_redis, profiles_connect_sqlite, profiles_delete,
    read_text_file,
    profiles_list, profiles_retry_open, profiles_safe_mode, profiles_set_password,
    profiles_startup_error, profiles_unlock_database, profiles_upsert, recent_connections,
    record_recent_connection, redis_del, redis_exec, redis_expire, redis_key_metas,
    redis_keyspace, redis_read_key, redis_scan, redis_scan_page, redis_set,
    ssh_tunnel_close, ssh_tunnel_list, ssh_tunnel_open, themes_copy, themes_dir,
    themes_install_url, themes_list, themes_read, write_bytes_file, write_text_file,
};
use updates::update_check;

#[tauri::command]
fn app_info() -> serde_json::Value {
    serde_json::json!({
        "name": "Querya",
        "stack": "tauri2-vue3",
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
    })
}

/// #2691: the directory the persistent log lives in (Help → Open Logs
/// Folder — Flutter `openLogsFolder` parity).
#[tauri::command]
fn logs_directory() -> String {
    querya_log::logs_directory().display().to_string()
}

/// #2691: the end of the persistent log, oldest first (Help → Copy
/// Diagnostics — Flutter `QueryaLog.tail` parity).
#[tauri::command]
fn log_tail(count: Option<usize>) -> Vec<String> {
    querya_log::tail(
        &querya_log::logs_directory(),
        count.unwrap_or(querya_log::DEFAULT_TAIL),
    )
}

/// #2106: portable state for the About badge (Flutter parity: the
/// PreferencesAboutSection PORTABLE badge). `dataDir` is where local data
/// lives right now — the `QueryaData` sidecar when portable, the OS
/// application-support dir otherwise.
#[tauri::command]
fn portable_info() -> serde_json::Value {
    serde_json::json!({
        "portable": crate::portable::resolve_portable_root().is_some(),
        "dataDir": crate::portable::data_directory().display().to_string(),
    })
}

/// Canonical host OS for chrome layout (`macos` / `windows` / `linux` / other).
#[tauri::command]
fn host_platform() -> String {
    match std::env::consts::OS {
        "macos" => "macos".into(),
        "windows" => "windows".into(),
        "linux" => "linux".into(),
        other => other.into(),
    }
}

/// Build the main window from `tauri.conf.json`, applying OS chrome rules.
///
/// - **macOS:** native traffic lights via `titleBarStyle: Overlay` + `hiddenTitle`
///   (decorations stay on). Custom HTML title bar sits under the system controls.
/// - **Windows / Linux:** undecorated; frontend draws Fluent-style caption buttons.
fn open_main_window(app: &tauri::App) -> tauri::Result<()> {
    use tauri::WebviewWindowBuilder;

    let mut cfg = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or_else(|| tauri::Error::WindowNotFound)?;

    // Overlay + hiddenTitle + trafficLightPosition stay in tauri.conf.json (macOS).
    cfg.decorations = cfg!(target_os = "macos");
    // #2730: the webview inspector is debug-only — Tauri 2 defaults
    // devtools ON, so a release build would otherwise ship a live
    // console/eval in production.
    cfg.devtools = Some(cfg!(debug_assertions));

    WebviewWindowBuilder::from_config(app.handle(), &cfg)?.build()?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // #2691: the persistent log goes up BEFORE anything can log — every
    // crate's `log::*` output lands in `{data}/logs/querya.log`.
    crate::querya_log::install();
    log::info!(
        target: "querya",
        "Querya {} starting on {}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS
    );
    let registry = std::sync::Arc::new(ConnectionRegistry::new());
    // #2375: the driver-session runtime shares the extension host's Arc —
    // one child-process registry, two state layers.
    // #2563: the sandbox consent gate — one per app; every direct
    // launch of a `network: none` manifest routes through it.
    let ext_host = std::sync::Arc::new(
        ExtensionHost::new().with_consent(std::sync::Arc::new(SandboxConsent::default())),
    );
    let driver_sessions =
        std::sync::Arc::new(DriverSessionManager::new(std::sync::Arc::clone(&ext_host)));
    // #2396: the registry's tree source for extension driver connections.
    registry.attach_driver_runtime(std::sync::Arc::clone(&driver_sessions));
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // #2622: native macOS 26 chrome. NSGlassEffectView is PRIVATE API —
        // a macOS minor release can rename/remove it at any time; the plugin
        // falls back to NSVisualEffectView (and Win/Linux is a no-op), so a
        // broken private selector degrades the glass, never the app.
        .plugin(tauri_plugin_liquid_glass::init())
        .manage(std::sync::Arc::clone(&registry))
        .manage(KeyringSecretStore::shared())
        .manage(SshTunnelRegistry::new())
        .manage(McpController::new(registry))
        .manage(std::sync::Arc::clone(&ext_host))
        .manage(driver_sessions)
        .setup(|app| {
            use tauri::Manager;
            // #2292 R15: the store open (sqlite + schema migrations) is
            // blocking I/O — run it in parallel with the window build
            // instead of serially in front of it. The join lands before
            // setup returns, so every command sees the managed store.
            let store_task = std::thread::spawn(ProfileStore::open_default);
            open_main_window(app)
                .map_err(|e| std::io::Error::other(format!("open main window: {e}")))?;
            // #2107: a corrupt/locked querya.db no longer kills startup — the
            // store stays deferred and reports the saved open error to the
            // commands, which is what the frontend recovery screen detects
            // (`profiles_startup_error`). Flutter parity: `LocalDb.open()`
            // throws and `QueryaStartupRecoveryApp` takes over the launch.
            let store = match store_task.join() {
                Ok(Ok(store)) => store,
                Ok(Err(e)) => {
                    log::warn!(
                        target: "querya",
                        "profile store open failed, startup recovery pending: {e}"
                    );
                    ProfileStore::deferred(ProfileStore::default_path(), e)
                }
                Err(_) => {
                    return Err(std::io::Error::other("profile store thread panicked").into());
                }
            };
            // #2098: the MCP activity log persists through the same
            // app-data SQLite — the controller (managed earlier) gets the
            // shared Arc, while Tauri commands keep `State<Arc<ProfileStore>>`.
            let store = std::sync::Arc::new(store);
            app.state::<McpController>()
                .set_activity(std::sync::Arc::clone(&store), Some(app.handle().clone()));
            // #2372: env-gated MCP auto-start for the headless L2 runs —
            // the endpoint file is written before any client connects. The
            // gate is unset on a normal startup, which never gets here.
            // Best-effort: a failed auto-start leaves the dialog path
            // (mcp_start) as the only way up, and the headless check
            // fails on the client side.
            if crate::mcp::headless::enabled() {
                let registry = app.state::<std::sync::Arc<ConnectionRegistry>>();
                let controller = app.state::<McpController>();
                match crate::mcp::headless::auto_start(
                    registry.inner(),
                    controller.inner(),
                    &store,
                    None,
                ) {
                    Ok(McpStatus::Running { port, .. }) => {
                        log::info!(target: "querya", "headless mcp: auto-started on port {port}")
                    }
                    Ok(other) => {
                        log::info!(target: "querya", "headless mcp: auto-start reported {other:?}")
                    }
                    Err(e) => {
                        log::error!(target: "querya", "headless mcp: auto-start failed: {e}")
                    }
                }
            }
            app.manage(store);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            logs_directory,
            log_tail,
            portable_info,
            host_platform,
            update_check,
            db_disconnect,
            db_test_connection,
            db_list_columns,
            db_list_children,
            db_describe_object,
            db_object_ddl,
            db_mysql_object_detail,
            db_mysql_overview,
            db_postgres_object_detail,
            db_postgres_overview,
            db_sqlite_overview,
            db_erd_schema,
            erd_layout_read,
            erd_layout_write,
            db_execute_query,
            db_cancel_query,
            db_apply_staging,
            db_preview_staging,
            db_grid_schema,
            db_table_row_counts,
            redis_keyspace,
            redis_scan,
            redis_scan_page,
            redis_set,
            redis_key_metas,
            redis_read_key,
            redis_exec,
            redis_del,
            redis_expire,
            mongo_list_databases,
            mongo_list_collections,
            mongo_find,
            mongo_count_documents,
            mongo_insert_document,
            mongo_replace_document,
            mongo_delete_document,
            mongo_mql_execute,
            mongo_list_indexes,
            mongo_create_index,
            mongo_drop_index,
            mongo_collection_stats,
            mongo_create_collection,
            mongo_drop_collection,
            profiles_list,
            profiles_upsert,
            profiles_bastion_form,
            profiles_delete,
            profiles_set_password,
            // #2107: the startup recovery actions (Flutter recovery screen).
            profiles_startup_error,
            profiles_retry_open,
            profiles_unlock_database,
            profiles_backup_database,
            profiles_safe_mode,
            folders_list,
            folders_upsert,
            folders_delete,
            history_record,
            history_list,
            history_clear,
            history_set_pinned,
            recent_connections,
            record_recent_connection,
            profiles_connect_sqlite,
            profiles_connect_postgres,
            profiles_connect_mysql,
            profiles_connect_redis,
            profiles_connect_mongo,
            ssh_tunnel_open,
            ssh_tunnel_close,
            ssh_tunnel_list,
            mcp_start,
            mcp_stop,
            mcp_status,
            mcp_shim_executable,
            mcp_regenerate,
            mcp_set_shared_ids,
            mcp_list_activity,
            mcp_clear_activity,
            ext_host_start,
            ext_host_call,
            ext_host_stop,
            ext_host_stderr_tail,
            ext_host_consent_pending,
            ext_host_consent_settle,
            ext_host_request_consent,
            ext_registry_scan,
            ext_install_archive,
            ext_install_marketplace,
            ext_uninstall,
            ext_marketplace_list,
            ext_hello_panel_executable,
            ext_extension_executable,
            ext_extensions_dir,
            ext_palette_commands,
            ext_command_targets,
            ext_command_execute,
            ext_driver_start,
            ext_driver_stop,
            ext_driver_capabilities,
            ext_driver_server_stats,
            ext_driver_object_metadata,
            themes_list,
            themes_read,
            themes_copy,
            themes_install_url,
            themes_dir,
            read_text_file,
            write_text_file,
            write_bytes_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
