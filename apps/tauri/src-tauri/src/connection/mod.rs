//! Shared connection layer for Querya drivers (SQLite first, then PG/MySQL/…).

mod driver_object_tree;
mod erd;
mod error;
mod id;
mod introspect;
pub(crate) mod manager;
pub(crate) mod mongo;
mod mongo_object_tree;
pub(crate) mod mysql;
mod mysql_erd;
mod mysql_object_detail;
mod mysql_object_tree;
pub(crate) mod mysql_query;
mod mysql_stats;
mod object_ddl;
mod object_tree;
pub(crate) mod postgres;
mod postgres_erd;
mod postgres_object_detail;
mod postgres_object_tree;
pub(crate) mod postgres_query;
mod postgres_stats;
mod query;
pub(crate) mod redis;
mod redis_object_tree;
mod row_counts;
pub(crate) mod runtime;
mod smoke_slice;
mod sql_guard;
mod sqlite;
mod sqlite_erd;
mod sqlite_introspect;
mod sqlite_object_tree;
pub(crate) mod sqlite_query;
pub(crate) mod ssl;
pub(crate) mod url_naming;
pub(crate) mod url_sanitize;

/// #2036: resolves when the cancel flag is set — a 50 ms poll: cancelling
/// is a user action, not a hot loop. Shared by the pg/mysql streamers.
pub(crate) async fn wait_for_cancel(flag: &std::sync::atomic::AtomicBool) {
    while !flag.load(std::sync::atomic::Ordering::SeqCst) {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// Statement / execution timeout for streaming queries (#2022).
///
/// Postgres gets it as `statement_timeout` and MySQL as
/// `max_execution_time` (server-side cancellation); SQLite cancels through
/// its interrupt handle when the deadline elapses. Override with
/// `QUERYA_QUERY_TIMEOUT_SECS`.
pub fn query_timeout() -> std::time::Duration {
    std::env::var("QUERYA_QUERY_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|secs| *secs > 0)
        .map(|secs| secs.min(MAX_TIMEOUT_SECS))
        .map(std::time::Duration::from_secs)
        .unwrap_or(std::time::Duration::from_secs(30))
}

/// Ceiling for the env override: MySQL's `max_execution_time` is a u32
/// count of milliseconds, so this is the largest budget every driver can
/// actually enforce (#2022 review).
const MAX_TIMEOUT_SECS: u64 = 4_294_967;

/// Test support for the env knob above: cargo runs tests in parallel and
/// each driver reads `QUERYA_QUERY_TIMEOUT_SECS` at query (or pool) time,
/// so timeout tests hold this guard across set → work → remove. (#2022)
#[cfg(test)]
pub(crate) fn with_query_timeout_env<T>(secs: &str, f: impl FnOnce() -> T) -> T {
    use std::sync::{Mutex, OnceLock};
    static GUARD: OnceLock<Mutex<()>> = OnceLock::new();
    let _guard = GUARD
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    std::env::set_var("QUERYA_QUERY_TIMEOUT_SECS", secs);
    let out = f();
    std::env::remove_var("QUERYA_QUERY_TIMEOUT_SECS");
    out
}

pub use erd::{ErdColumn, ErdRelation, ErdSchema, ErdTable};
pub use error::{ConnectionError, ConnectionResult};
pub use id::{ConnectionId, DriverKind};
pub use introspect::{ColumnMeta, RelationRowCount, SchemaObject, SchemaObjectKind, TableSchema};
pub use manager::{ConnectionConfig, ConnectionManager, ConnectionRegistry};
pub use mongo::{
    MongoCollectionStat, MongoFindResult, MongoIndexInfo, MongoMqlResult, MqlStatement,
};
pub use mysql_object_detail::MysqlObjectDetail;
pub use mysql_stats::MySqlOverview;
pub use object_tree::{
    database_id, folder_id, schema_id, schemas_folder_id, ObjectTreeProvider, SchemaFolderKind,
    SqlObjectKind, SqlObjectNode,
};
pub use postgres_object_detail::PostgresObjectDetail;
pub use postgres_stats::PostgresOverview;
pub use query::QueryEvent;
pub use redis::{
    RedisDbKeyspace, RedisExecOutput, RedisKeyMeta, RedisKeyView, RedisScanPage,
    RedisScanPageWithMetas, Ttl,
};
pub use sql_guard::assert_read_only;
pub use sqlite_introspect::SqliteOverview;
