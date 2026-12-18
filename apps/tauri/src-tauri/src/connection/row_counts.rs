//! #2100 — the QuickSwitcher's row-count batch: one call answers the row
//! count of every relation a connection exposes, so the switcher shows
//! counts without a COUNT round trip per row. SQLite counts exactly; PG's
//! `reltuples` and MySQL's `information_schema.TABLE_ROWS` are the
//! planner/statistics estimates (a never-analyzed PG relation and a MySQL
//! view carry `None` instead of a misleading zero).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::introspect::{RelationRowCount, SchemaObjectKind};
use super::mysql::{decode_text, MysqlSession};
use super::object_tree::{mysql_relation_kind, pg_relation_kind, SqlObjectKind};
use super::postgres::PostgresSession;
use super::runtime;
use sqlx::Row;
use std::fmt::Display;
use std::sync::Arc;

/// #2731 #18 — `reltuples` is -1 until the planner analyzes the
/// relation; the production mapping lives HERE so its test exercises the
/// real code path instead of a re-implementation.
fn reltuples_to_count(reltuples: Option<i64>) -> Option<i64> {
    match reltuples {
        Some(n) if n >= 0 => Some(n),
        _ => None,
    }
}

fn pg_err(e: impl Display) -> ConnectionError {
    ConnectionError::driver(DriverKind::Postgres, e.to_string())
}

fn mysql_err(e: impl Display) -> ConnectionError {
    ConnectionError::driver(DriverKind::Mysql, e.to_string())
}

/// SQLite: exact `COUNT(*)` per table/view, in the tree's own listing
/// order (tables before views, alphabetical within each).
pub fn sqlite_counts(conn: &rusqlite::Connection) -> ConnectionResult<Vec<RelationRowCount>> {
    // #2731 #14: the tree's own listing IS the source — `list_tables`
    // already owns the catalog query and its ordering.
    let listed = super::sqlite_introspect::list_tables(conn)?;
    // #2724 #8: ONE prepare+execute — a UNION ALL of per-relation counts
    // replaces the format!+query_row-per-table N+1. The listed order
    // (tables before views, alphabetical) IS the UNION ALL's row order.
    let parts: Vec<String> = listed
        .iter()
        .map(|obj| {
            format!(
                "SELECT count(*) FROM {}",
                super::sqlite_introspect::quote_ident(&obj.name)
            )
        })
        .collect();
    let counts: Vec<i64> = if parts.is_empty() {
        Vec::new()
    } else {
        let mut stmt = conn.prepare(&parts.join(" UNION ALL "))?;
        let counts = stmt
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        counts
    };
    let mut out = Vec::with_capacity(listed.len());
    for (obj, count) in listed.into_iter().zip(counts) {
        let sql_kind = match obj.kind {
            SchemaObjectKind::View => SqlObjectKind::View,
            SchemaObjectKind::Table => SqlObjectKind::Table,
        };
        out.push(RelationRowCount {
            database: None,
            schema: "main".to_owned(),
            name: obj.name,
            kind: sql_kind,
            row_count: Some(count),
        });
    }
    Ok(out)
}

/// Postgres: `reltuples` estimates across every non-template database —
/// the tree spans the sibling pools, so the counts must too. A denied
/// sibling database is skipped: its relations stay searchable and only
/// lose the count cell (the switcher's rows never fail on a count).
/// Partition CHILDREN are excluded (#2731): the tree already reads them
/// as not-a-relation (`NOT c.relispartition`, postgres_object_tree's
/// Tables filter) — the two must not disagree on "relation".
pub fn postgres_counts(session: &PostgresSession) -> ConnectionResult<Vec<RelationRowCount>> {
    let databases: Vec<String> = session.with_pool(|pool| {
        let pool = pool.clone();
        runtime::block_on_handed_off(async move {
            sqlx::query_scalar::<_, String>(
                "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
            )
            .fetch_all(&pool)
            .await
            .map_err(pg_err)
        })
    })?;
    let mut out = Vec::new();
    for database in databases {
        let session = session.clone_handle();
        // #2267 pattern: the hand-off future owns the database name for
        // the call; the loop keeps its own copy for the rows' segment.
        let db_for_query = database.clone();
        let result = runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db_for_query).await?;
            sqlx::query(
                "SELECT n.nspname, c.relname, c.relkind::text, c.reltuples::bigint
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relkind IN ('r', 'p', 'v', 'm')
                   AND NOT c.relispartition
                   AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
                   AND n.nspname NOT LIKE 'pg\\_temp%' ESCAPE '\\'
                   AND n.nspname NOT LIKE 'pg\\_toast\\_temp%' ESCAPE '\\'
                 ORDER BY 1, 2",
            )
            .fetch_all(&pool)
            .await
            .map_err(pg_err)
        });
        let rows = match result {
            Ok(rows) => rows,
            // #2731 #19: a denied sibling database used to vanish with no
            // trace — the skip rides stderr like headless.rs's drops do.
            Err(e) => {
                eprintln!("row_counts: database `{database}` unreadable: {e}");
                continue;
            }
        };
        // #2706: reserve for this database's rows, and share ONE db
        // string across them (Arc clone per row, not database.clone()).
        out.reserve(rows.len());
        let db_arc: Arc<str> = Arc::from(database.as_str());
        for row in rows {
            let schema: String = row.get(0);
            let name: String = row.get(1);
            let relkind: String = row.get(2);
            // reltuples is NOT NULL in pg_class, but the decode stays
            // total — a NULL (or a future catalog change) degrades to
            // "no estimate" instead of panicking the batch.
            let reltuples: Option<i64> = row.get(3);
            let kind = pg_relation_kind(&relkind);
            out.push(RelationRowCount {
                database: Some(Arc::clone(&db_arc)),
                schema,
                name,
                kind,
                row_count: reltuples_to_count(reltuples),
            });
        }
    }
    Ok(out)
}

/// MySQL: `information_schema.TABLES` estimates for every user database.
/// TABLE_ROWS is a BIGINT UNSIGNED (NULL for views) — the u64 decode, not
/// an i64 one; the name columns carry the #2268 VARBINARY decode.
pub fn mysql_counts(session: &MysqlSession) -> ConnectionResult<Vec<RelationRowCount>> {
    session.with_pool(|pool| {
        let pool = pool.clone();
        runtime::block_on_handed_off(async move {
            let rows = sqlx::query(
                "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS
                 FROM information_schema.TABLES
                 WHERE TABLE_SCHEMA NOT IN
                   ('information_schema', 'mysql', 'performance_schema', 'sys')
                 ORDER BY TABLE_SCHEMA, TABLE_NAME",
            )
            .fetch_all(&pool)
            .await
            .map_err(mysql_err)?;
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let schema = decode_text(&row, 0).map_err(mysql_err)?;
                let name = decode_text(&row, 1).map_err(mysql_err)?;
                let table_type = decode_text(&row, 2).map_err(mysql_err)?;
                // Unknown TABLE_TYPE degrades to Table (old batch
                // behaviour); the tree's own mapping is the source now.
                let kind = mysql_relation_kind(&table_type).unwrap_or(SqlObjectKind::Table);
                // A decode mismatch degrades to "no estimate" (the
                // hidden count cell), never a failed batch; the u64→i64
                // cast is checked so an out-of-range estimate hides too.
                let table_rows: Option<u64> = row.try_get("TABLE_ROWS").unwrap_or(None);
                out.push(RelationRowCount {
                    database: None,
                    schema,
                    name,
                    kind,
                    row_count: table_rows.and_then(|n| i64::try_from(n).ok()),
                });
            }
            Ok(out)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// SQLite exact counts over an in-memory fixture — the pure half of
    /// the batch (the server drivers' live tests sit in their own tree
    /// test modules, which own the connect scaffolding).
    #[test]
    fn sqlite_counts_are_exact() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
             INSERT INTO users (name) VALUES ('a'), ('b'), ('c');
             CREATE VIEW v_users AS SELECT id FROM users;
             CREATE TABLE empty_t (id INTEGER);",
        )
        .unwrap();
        let counts = sqlite_counts(&conn).unwrap();
        let users = counts
            .iter()
            .find(|c| c.name == "users")
            .expect("users row");
        assert_eq!(users.kind, SqlObjectKind::Table);
        assert_eq!(users.row_count, Some(3));
        assert_eq!(users.schema, "main");
        assert_eq!(users.database, None);
        let view = counts.iter().find(|c| c.name == "v_users").unwrap();
        assert_eq!(view.kind, SqlObjectKind::View);
        assert_eq!(view.row_count, Some(3));
        let empty = counts.iter().find(|c| c.name == "empty_t").unwrap();
        assert_eq!(empty.row_count, Some(0));
        // The tree's listing order: tables (alphabetical) before views.
        let names: Vec<_> = counts.iter().map(|c| c.name.as_str()).collect();
        let users_at = names.iter().position(|n| *n == "users").unwrap();
        let view_at = names.iter().position(|n| *n == "v_users").unwrap();
        assert!(users_at < view_at);
    }

    /// The PG estimate mapping — #2731 #18: the test now runs the
    /// PRODUCTION function (`reltuples_to_count`), not a copy of it.
    /// `reltuples < 0` (never analyzed) is `None`, the honest "no
    /// estimate", never a misleading zero.
    #[test]
    fn reltuples_negative_maps_to_none() {
        assert_eq!(reltuples_to_count(Some(-1)), None);
        assert_eq!(reltuples_to_count(None), None);
        assert_eq!(reltuples_to_count(Some(0)), Some(0));
        assert_eq!(reltuples_to_count(Some(42)), Some(42));
    }
}
