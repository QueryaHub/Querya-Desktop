//! Extension-driver [`ObjectTreeProvider`] (#2396): the driver session's
//! `db.getSchemaTree`/`db.expandTreeNode` surface IS the tree contract —
//! the same wire the tester probes ride (#2375). The registry owns the
//! cache + liveness (a driver connection has no registry session; the
//! driver-session runtime does — `DriverSessionManager::is_alive`).
//!
//! #2634 verified this tree as clickhouse's provider: the live test below
//! builds, expands and evicts against the clickhouse container, and the
//! registry's `driver_of`/`is_connected` now resolve driver sessions here
//! too — the data lane (#2634) rides the same runtime.

use std::sync::Arc;

use serde_json::Value;

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::introspect::{ColumnMeta, TableSchema};
use super::object_tree::{ObjectTreeProvider, SqlObjectKind, SqlObjectNode};
use super::runtime;
use crate::extensions::DriverSessionManager;

/// The runtime's default database — `build_connect_params` falls back to
/// it, so a table id without a database segment resolves there too.
const DEFAULT_DATABASE: &str = "default";

pub struct DriverObjectTree {
    drivers: Arc<DriverSessionManager>,
    connection_id: ConnectionId,
    /// The serving driver id — pinned at construction (the session is
    /// live then) so the error mapping can name it even after an evict.
    driver_id: String,
}

/// The driver's node `type` → the tree's [`SqlObjectKind`]. Unknown
/// types are virtual groups ([`SqlObjectKind::Folder`]) — the shape is
/// driver-defined, and a group row is the honest reading of a kind the
/// tree does not model.
fn node_kind(type_str: &str) -> SqlObjectKind {
    match type_str {
        "database" => SqlObjectKind::Database,
        "schema" => SqlObjectKind::Schema,
        "table" => SqlObjectKind::Table,
        "view" => SqlObjectKind::View,
        "materializedView" | "materialized_view" | "materializedview" => {
            SqlObjectKind::MaterializedView
        }
        "column" => SqlObjectKind::Column,
        "index" => SqlObjectKind::Index,
        "function" => SqlObjectKind::Function,
        "procedure" => SqlObjectKind::Procedure,
        "trigger" => SqlObjectKind::Trigger,
        // #2731: the kinds SqlObjectKind grew in #2624 — a driver
        // reporting one maps to its kind instead of silently degrading
        // to a Folder.
        "sequence" => SqlObjectKind::Sequence,
        "type" => SqlObjectKind::Type,
        "collection" => SqlObjectKind::Collection,
        "key" => SqlObjectKind::Key,
        _ => {
            // #2730 review: an UNMAPPED singular kind is observable, not
            // silent; the group-row reading ("…Group" — the driver's
            // virtual-group vocabulary) stays the documented fallback.
            if !type_str.ends_with("Group") {
                eprintln!(
                    "driver_object_tree: unmapped node kind {type_str:?} — reading it as a Folder group"
                );
            }
            SqlObjectKind::Folder
        }
    }
}

/// One wire node → a tree node. The id passes through as-is (durable —
/// the expand call takes the driver's own id); the name falls back to
/// the id's last segment when the driver omits one.
fn map_node(node: &Value, parent_id: Option<&str>) -> Option<SqlObjectNode> {
    let id = node["id"].as_str()?.to_owned();
    let name = node["name"].as_str().map(str::to_owned).unwrap_or_else(|| {
        id.rsplit('.')
            .next()
            .filter(|segment| !segment.is_empty())
            .unwrap_or(id.as_str())
            .to_owned()
    });
    let type_str = node["type"].as_str().unwrap_or("folder");
    Some(SqlObjectNode::new(
        id,
        name,
        node_kind(type_str),
        None,
        // #2706: the parent id is shared per expansion (Arc).
        parent_id.map(Arc::from),
    ))
}

/// A table object id → (database, table). The id shape is
/// driver-defined; the convention the live clickhouse driver follows is
/// `database.table`, and the runtime's default database covers the
/// segment-less id.
fn split_table_id(object_id: &str) -> (&str, &str) {
    match object_id.rsplit_once('.') {
        Some((db, table)) if !db.is_empty() && !table.is_empty() => (db, table),
        _ => (DEFAULT_DATABASE, object_id),
    }
}

impl DriverObjectTree {
    pub fn new(
        drivers: Arc<DriverSessionManager>,
        connection_id: ConnectionId,
        driver_id: String,
    ) -> Self {
        Self {
            drivers,
            connection_id,
            driver_id,
        }
    }

    fn wire_error(&self, message: String) -> ConnectionError {
        ConnectionError::Driver {
            driver: DriverKind::Extension(self.driver_id.clone()),
            message,
        }
    }
}

impl ObjectTreeProvider for DriverObjectTree {
    fn list_children(&self, parent_id: Option<&str>) -> ConnectionResult<Vec<SqlObjectNode>> {
        let drivers = Arc::clone(&self.drivers);
        let connection_id = self.connection_id.clone();
        // #2706: the parent id is shared per expansion (Arc).
        let parent = parent_id.map(Arc::from);
        // The error mapping stays OUTSIDE the future: `wire_error` names the
        // pinned driver id, and the future itself must be Send + 'static.
        let nodes = runtime::block_on_handed_off(async move {
            let value = match parent.as_deref() {
                None => drivers.get_schema_tree(connection_id.as_str()).await,
                Some(pid) => drivers.expand_tree_node(connection_id.as_str(), pid).await,
            }?;
            let nodes = value["nodes"].as_array().cloned().unwrap_or_default();
            Ok::<_, String>(
                nodes
                    .iter()
                    .filter_map(|node| map_node(node, parent.as_deref()))
                    .collect(),
            )
        })
        .map_err(|e| self.wire_error(e))?;
        Ok(nodes)
    }

    fn describe(&self, object_id: &str) -> ConnectionResult<TableSchema> {
        // The driver's getTableSchema — RECOMMENDED, err-is-answer
        // (#2375): a driver that does not implement it answers an error
        // and the UI falls back; the recommended-method contract.
        let (database, table) = split_table_id(object_id);
        let drivers = Arc::clone(&self.drivers);
        let connection_id = self.connection_id.clone();
        let database = database.to_owned();
        let table = table.to_owned();
        let value = runtime::block_on_handed_off(async move {
            drivers
                .get_table_schema(connection_id.as_str(), &database, None, &table)
                .await
        })
        .map_err(|e| self.wire_error(e))?;
        // The move above consumed the first pair — re-derive from the
        // object id (split_table_id borrows it, so no clone needed).
        let (database, table) = split_table_id(object_id);
        Ok(to_table_schema(&value, database, table))
    }
}

/// The wire schema → [`TableSchema`]: lenient on every field — the
/// shape is driver-defined, and a missing field reads as the honest
/// empty (the UI's fallback contract).
fn to_table_schema(value: &Value, database: &str, table: &str) -> TableSchema {
    let columns = value["columns"]
        .as_array()
        .map(|cols| {
            cols.iter()
                .filter_map(|col| {
                    let name = col["name"].as_str()?.to_owned();
                    Some(ColumnMeta {
                        name,
                        data_type: col["type"]
                            .as_str()
                            .or_else(|| col["data_type"].as_str())
                            .unwrap_or_default()
                            .to_owned(),
                        is_nullable: col["nullable"].as_bool().unwrap_or(false),
                        is_primary_key: col["primary_key"].as_bool().unwrap_or(false)
                            || col["is_primary_key"].as_bool().unwrap_or(false),
                        primary_key_position: col["primary_key_position"]
                            .as_i64()
                            .and_then(|v| i32::try_from(v).ok()),
                        default_value: col["default"]
                            .as_str()
                            .or_else(|| col["default_value"].as_str())
                            .map(str::to_owned),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let primary_keys = value["primary_keys"]
        .as_array()
        .map(|keys| {
            keys.iter()
                .filter_map(|k| k.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    TableSchema {
        table_name: table.to_owned(),
        schema: Some(database.to_owned()),
        columns,
        primary_keys,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::connection::manager::ConnectionRegistry;
    use crate::extensions::marketplace;
    use crate::extensions::{DriverSessionManager, ExtensionHost};
    use crate::profiles::ConnectionProfile;

    fn temp_root(prefix: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("querya_{prefix}_{}_{nanos}", std::process::id()))
    }

    /// #2396 review round: the next failure reads in seconds. A single
    /// wire call's own budget is the manifest's 600 s rpc timeout — round
    /// 1 spent all of it on a stalled `db.getSchemaTree` without a word.
    /// The watchdog runs the call on its own thread and fails at
    /// `budget`, distinguishing "stalled" from the driver's own error;
    /// a slow-but-alive success still announces itself past 30 s.
    fn watchdog<T>(
        label: &str,
        budget: std::time::Duration,
        call: impl FnOnce() -> ConnectionResult<T> + Send + 'static,
    ) -> T
    where
        T: Send + 'static,
    {
        let (tx, rx) = std::sync::mpsc::channel();
        let started = std::time::Instant::now();
        std::thread::spawn(move || {
            let _ = tx.send(call());
        });
        match rx.recv_timeout(budget) {
            Ok(Ok(value)) => {
                let elapsed = started.elapsed();
                if elapsed.as_secs() >= 30 {
                    eprintln!("{label}: ok after {elapsed:?} — the container was slow");
                }
                value
            }
            Ok(Err(err)) => panic!("{label} after {:?}: {err:?}", started.elapsed()),
            Err(_) => panic!(
                "{label}: no answer within {:?} — the container or the \
                 driver child stalled (round 1 read: a 600 s rpc timeout \
                 with the child's response never read)",
                budget
            ),
        }
    }

    /// The id/name mapping: the driver's id passes through, the name
    /// falls back to the id's last segment, and an unknown type reads as
    /// a virtual group (#2396).
    #[test]
    fn maps_wire_nodes() {
        let node = serde_json::json!({
            "id": "default.events",
            "name": "events",
            "type": "table",
        });
        let mapped = map_node(&node, Some("default")).expect("maps");
        assert_eq!(mapped.id, "default.events");
        assert_eq!(mapped.name, "events");
        assert_eq!(mapped.kind, SqlObjectKind::Table);
        assert_eq!(mapped.parent_id.as_deref(), Some("default"));

        let nameless = serde_json::json!({ "id": "default.audit_log", "type": "table" });
        assert_eq!(map_node(&nameless, None).expect("maps").name, "audit_log");

        let group = serde_json::json!({ "id": "default.tables", "type": "tableGroup" });
        assert_eq!(
            map_node(&group, None).expect("maps").kind,
            SqlObjectKind::Folder
        );

        // No id → dropped, not a panic.
        assert!(map_node(&serde_json::json!({ "name": "x" }), None).is_none());
    }

    /// #2731: the kinds SqlObjectKind grew in #2624 — a driver reporting
    /// one maps to its kind instead of silently degrading to a Folder.
    #[test]
    fn maps_the_2624_kinds() {
        for (type_str, kind) in [
            ("sequence", SqlObjectKind::Sequence),
            ("type", SqlObjectKind::Type),
            ("collection", SqlObjectKind::Collection),
            ("key", SqlObjectKind::Key),
        ] {
            assert_eq!(node_kind(type_str), kind, "driver type {type_str:?}");
        }
        // The unknown-kind reading is unchanged: a Folder.
        assert_eq!(node_kind("widget"), SqlObjectKind::Folder);
    }

    /// The table-id split: `db.table` splits at the LAST dot (a dotted
    /// name keeps its database), the segment-less id takes the runtime's
    /// default database.
    #[test]
    fn splits_table_ids() {
        assert_eq!(split_table_id("default.events"), ("default", "events"));
        assert_eq!(split_table_id("analytics.a.b"), ("analytics.a", "b"));
        assert_eq!(split_table_id("events"), (DEFAULT_DATABASE, "events"));
    }

    /// #2396 live: the registry serves the driver connection's tree —
    /// build (roots) + expand — against the clickhouse container, with
    /// the same skip gates as the driver-session live test. The eviction
    /// halves ride along: the `ext_driver_stop` path drops the cache on
    /// disconnect, and the lazy dead-session eviction (#2375) drops it
    /// when the session died without a stop command.
    ///
    /// A MULTI-THREAD runtime on purpose (`crate::test_runtime::
    /// live_driver_runtime` — the starvation lesson of CI round 1 lives
    /// there): the driver child's stdout reader belongs to the runtime
    /// current at `ensure_connected`, and the sync tree calls block the
    /// driving thread on their result channel — a current-thread runtime
    /// would starve the reader.
    #[test]
    fn the_driver_object_tree_builds_and_evicts() {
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

        let rt = crate::test_runtime::live_driver_runtime();
        rt.block_on(async move {
            let root = temp_root("tree-live");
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
            std::env::set_var("QUERYA_EXTENSIONS_DIR", &root);

            let mut p = ConnectionProfile::new_sqlite("t", "/tmp/querya-tree-test.db");
            p.id = "clickhouse-tree-live".to_owned();
            p.driver = DriverKind::Extension("clickhouse".into());
            p.host = Some(host.clone());
            p.port = Some(port as i64);
            p.username =
                Some(std::env::var("QUERYA_CLICKHOUSE_USER").unwrap_or_else(|_| "querya".into()));
            let password = Some(
                std::env::var("QUERYA_CLICKHOUSE_PASSWORD").unwrap_or_else(|_| "querya".into()),
            );

            let drivers = Arc::new(DriverSessionManager::new(Arc::new(ExtensionHost::new())));
            drivers
                .ensure_connected(&p, password.as_deref())
                .await
                .expect("live driver session");

            // Readiness BEFORE the first RPC: the session is live and the
            // status surface names it — a failure here is the connect
            // half, not the tree half.
            assert!(
                drivers.is_alive("clickhouse-tree-live"),
                "the session is live before the first tree call"
            );
            let status = drivers.status("clickhouse-tree-live");
            assert!(
                status.connected && status.session.is_some(),
                "the status surface answers: {status:?}"
            );

            // A driver connection has no registry session — the opener
            // must never fire on the tree path.
            let registry = Arc::new(ConnectionRegistry::with_opener(|_cfg| {
                Err(ConnectionError::io(
                    "a driver connection has no registry session",
                ))
            }));
            registry.attach_driver_runtime(Arc::clone(&drivers));
            let cid = ConnectionId::from("clickhouse-tree-live");
            // Fail-fast budget for the wire calls: the manifest's rpc
            // timeout is 600 s — a stalled call reads in 2 min, not 10.
            let budget = std::time::Duration::from_secs(120);

            // Build: the roots ARE the driver's schema-tree root, cached
            // per connection (#2281 parity — a repeat open hands back the
            // same provider Arc).
            let tree = registry.object_tree(&cid).expect("tree served");
            let again = registry.object_tree(&cid).expect("cached tree");
            assert!(
                Arc::ptr_eq(&tree, &again),
                "the cache hands back one provider"
            );
            let reg_for_roots = Arc::clone(&registry);
            let cid_for_roots = cid.clone();
            let roots = watchdog("tree roots", budget, move || {
                reg_for_roots.list_children(&cid_for_roots, None)
            });
            assert!(!roots.is_empty(), "a live server has databases");
            assert!(
                roots.iter().all(|n| !n.id.is_empty() && !n.name.is_empty()),
                "mapped nodes carry ids + names: {roots:?}"
            );

            // Expand: the driver's own ids round-trip through the registry.
            let first = roots[0].id.clone();
            let reg_for_expand = Arc::clone(&registry);
            let cid_for_expand = cid.clone();
            let children = watchdog("expand the first root", budget, move || {
                reg_for_expand.list_children(&cid_for_expand, Some(&first))
            });
            assert!(
                children.iter().all(|n| !n.id.is_empty()),
                "children parse into nodes: {children:?}"
            );

            // Detail fallback: the clickhouse driver has no db.getTableSchema
            // — the error IS the answer (RECOMMENDED-method contract, #2375),
            // the UI owns the fallback.
            if let Some(table) = children.iter().find(|n| n.kind == SqlObjectKind::Table) {
                let err = registry.describe_object(&cid, &table.id).unwrap_err();
                assert!(matches!(err, ConnectionError::Driver { .. }), "{err:?}");
            }

            // #2807: the DDL lane — registry.object_ddl serves
            // db.getObjectDDL for extension drivers (the #2634 floor →
            // live). The probe table's node id follows the driver's own
            // convention (`table.<db>.<table>`).
            let probe_wire = crate::extensions::driver_session::wire_connection_id(
                "clickhouse-tree-live",
            );
            let probe = |sql: &str| {
                serde_json::json!({
                    "connectionId": probe_wire,
                    "sql": sql,
                    "limit": 1,
                })
            };
            let create = drivers
                .call(
                    "clickhouse-tree-live",
                    "db.query",
                    probe("CREATE TABLE IF NOT EXISTS default.querya_ddl_probe (x UInt64) ENGINE = MergeTree ORDER BY x"),
                )
                .await;
            assert!(create.is_ok(), "db.query CREATE TABLE: {create:?}");
            // The object id comes from the LIVE tree, not a hardcoded
            // convention string — the DDL lane rides the id the tree
            // serves (the security review's pin for the nodeType
            // differential: the driver reads the type from the id).
            let mut probe_id: Option<String> = None;
            let mut frontier: Vec<String> = {
                let reg = Arc::clone(&registry);
                let cid_for_roots = cid.clone();
                watchdog("ddl tree roots", budget, move || {
                    reg.list_children(&cid_for_roots, None)
                })
                .into_iter()
                .map(|node| node.id)
                .collect()
            };
            for _depth in 0..3 {
                let mut next: Vec<String> = vec![];
                for parent in std::mem::take(&mut frontier) {
                    let reg = Arc::clone(&registry);
                    let cid_for_expand = cid.clone();
                    let children = watchdog("ddl tree expand", budget, move || {
                        reg.list_children(&cid_for_expand, Some(&parent))
                    });
                    for node in children {
                        if node.name == "querya_ddl_probe" {
                            probe_id = Some(node.id);
                            break;
                        }
                        next.push(node.id);
                    }
                    if probe_id.is_some() {
                        break;
                    }
                }
                if probe_id.is_some() || next.is_empty() {
                    break;
                }
                frontier = next;
            }
            let probe_id =
                probe_id.expect("the live tree serves the probe table's node");
            let reg_for_ddl = Arc::clone(&registry);
            let cid_for_ddl = cid.clone();
            let ddl = watchdog("object_ddl", budget, move || {
                reg_for_ddl.object_ddl(&cid_for_ddl, &probe_id)
            });
            assert!(
                ddl.to_uppercase().contains("CREATE TABLE"),
                "the driver's DDL text: {ddl}"
            );
            let _ = drivers
                .call(
                    "clickhouse-tree-live",
                    "db.query",
                    probe("DROP TABLE IF EXISTS default.querya_ddl_probe"),
                )
                .await;

            // #2634 data lane: the registry resolves the driver's kind
            // through the runtime, and execute_query rides db.query —
            // the same QueryEvent stream the built-in streamers emit.
            use crate::connection::manager::ConnectionManager as _;
            use crate::connection::query::QueryEvent;
            assert_eq!(
                registry.driver_of(&cid),
                Some(DriverKind::Extension("clickhouse".into()))
            );
            let (result, events) = {
                let reg = Arc::clone(&registry);
                let cid_for_query = cid.clone();
                // The emit closure must be Send + 'static (the #2267
                // shape) — the events ride a channel, like db_execute_query.
                let (tx, rx) = std::sync::mpsc::channel::<QueryEvent>();
                watchdog("driver query", budget, move || {
                    let result = reg.execute_query(
                        &cid_for_query,
                        "SELECT 1",
                        Some(10),
                        None,
                        true, // confirmed — the guard's parse is the gate
                        false,
                        None,
                        None,
                        move |event| {
                            tx.send(event)
                                .map_err(|e| ConnectionError::io(e.to_string()))
                        },
                    );
                    let events: Vec<QueryEvent> = rx.iter().collect();
                    Ok((result, events))
                })
            };
            result.expect("the driver query lane answers");
            let rows = events.iter().find_map(|event| match event {
                QueryEvent::Rows { rows, .. } => Some(rows.get().to_owned()),
                _ => None,
            });
            assert_eq!(
                rows.as_deref(),
                Some("[[1]]"),
                "db.query's rows ride as one serialized array: {events:?}"
            );
            let row_count = events.iter().find_map(|event| match event {
                QueryEvent::Done { row_count, .. } => Some(*row_count),
                _ => None,
            });
            assert_eq!(row_count, Some(1));

            // Disconnect evicts (the ext_driver_stop path): the next open
            // reports NotFound instead of handing back a stale provider.
            drivers.disconnect("clickhouse-tree-live").await.unwrap();
            registry.evict_object_tree(&cid);
            assert!(matches!(
                registry.object_tree(&cid),
                Err(ConnectionError::NotFound { .. })
            ));

            // The lazy backstop: a session that dies WITHOUT a stop command
            // leaves the cached tree until the next call errors — and that
            // error evicts it. The password rides again: this reconnect is
            // a REAL connect (the session was torn down), not the idempotent
            // same-session return — clickhouse 403s a password-less one
            // (CI round 3 read).
            drivers
                .ensure_connected(&p, password.as_deref())
                .await
                .expect("reconnect for the dead-session probe");
            assert!(
                registry.object_tree(&cid).is_ok(),
                "rebuild after reconnect"
            );
            drivers.disconnect("clickhouse-tree-live").await.unwrap();
            let err = registry.list_children(&cid, None).unwrap_err();
            assert!(
                matches!(err, ConnectionError::Driver { .. }),
                "the stale tree reports the dead session: {err:?}"
            );
            assert!(matches!(
                registry.object_tree(&cid),
                Err(ConnectionError::NotFound { .. })
            ));

            std::env::remove_var("QUERYA_EXTENSIONS_DIR");
            let _ = std::fs::remove_dir_all(&root);
        });
        // Dropping the runtime joins the children's reader tasks — both
        // sessions above were disconnected (EOF) before this point.
        drop(rt);
    }
}
