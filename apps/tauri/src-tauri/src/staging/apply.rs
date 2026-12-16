//! Apply a [`TableMutationPlan`] inside a single DB transaction (#1889 / #1992).
//!
//! On success the caller should clear the staging buffer; on failure the
//! buffer is left intact and the database is rolled back.
//!
//! Drivers: SQLite (`rusqlite`), Postgres / MySQL (`sqlx` via shared runtime).

use super::dml::{
    generate_plan, quote_identifier, untyped_plan_columns, GeneratePlanInput, SqlDialect,
    TableMutationPlan,
};
use super::StagingBuffer;
use crate::connection::mysql::{decode_text, MySqlPool};
use crate::connection::postgres::PgPool;
use crate::connection::runtime;
use rusqlite::Connection;
use serde::Serialize;
use sqlx::{AssertSqlSafe, Row};
use std::collections::BTreeMap;
use std::fmt;

/// Column name → declared type, read from the live DB at apply time (#2025).
/// The generator needs types to tell a varchar holding the literal string
/// "NULL" from SQL NULL; untyped generation collapses the two.
type ColumnTypes = BTreeMap<String, String>;

/// Outcome of a successful apply. Over IPC everything is camelCase (#2127).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    pub statements_applied: usize,
    /**
     * Sum of every `execute()`'s rowcount (#2545) — the per-statement
     * rowcounts the wire used to discard.
     *
     * Dialect caveat (#2545 review): MySQL reports CHANGED rows, not WHERE
     * matches — sqlx never sets CLIENT_FOUND_ROWS — so a same-value UPDATE
     * counts 0 there. The gate then errs toward keeping the buffer: a
     * visible false positive, never a silent wipe.
     */
    pub rows_affected: u64,
    /**
     * Statements whose `execute()` reported 0 rows (#2545 review). The SUM
     * hides a partial miss — one concurrent change among several statements
     * still totals > 0 — so the caller gates on this count, not the sum:
     * any 0-row statement keeps the buffer instead of wiping the user's
     * edits silently. An EDITED script's own statements can also match 0
     * rows by intent (#2545 review) — counting them errs toward keeping
     * the buffer, the same visible-not-silent direction.
     */
    pub unmatched_statements: usize,
}

/// Typed apply failure (transaction already rolled back).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ApplyError {
    EmptyPlan,
    DialectMismatch {
        expected: String,
        got: String,
    },
    Execute {
        statement_index: usize,
        sql: String,
        message: String,
    },
    Transaction {
        message: String,
    },
    /// Column-type fetch failed and the plan would lose its typing (#2025).
    Metadata {
        message: String,
    },
}

impl fmt::Display for ApplyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyPlan => write!(f, "staging plan is empty"),
            Self::DialectMismatch { expected, got } => {
                write!(f, "plan dialect {got} does not match connection {expected}")
            }
            Self::Execute {
                statement_index,
                message,
                ..
            } => write!(f, "statement {statement_index} failed: {message}"),
            Self::Transaction { message } => write!(f, "transaction error: {message}"),
            Self::Metadata { message } => write!(f, "column type lookup failed: {message}"),
        }
    }
}

impl std::error::Error for ApplyError {}

fn dialect_name(d: SqlDialect) -> &'static str {
    match d {
        SqlDialect::Postgres => "postgres",
        SqlDialect::Mysql => "mysql",
        SqlDialect::Sqlite => "sqlite",
    }
}

/// Execute every statement in `plan` atomically on a SQLite connection.
pub fn apply_plan_sqlite(
    conn: &Connection,
    plan: &TableMutationPlan,
) -> Result<ApplyResult, ApplyError> {
    if !matches!(plan.dialect, SqlDialect::Sqlite) {
        return Err(ApplyError::DialectMismatch {
            expected: "sqlite".into(),
            got: dialect_name(plan.dialect).into(),
        });
    }
    if plan.is_empty() {
        return Err(ApplyError::EmptyPlan);
    }

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;

    let mut rows_affected: u64 = 0;
    let mut unmatched = 0usize;
    for (i, stmt) in plan.statements.iter().enumerate() {
        let rows = tx
            .execute(&stmt.sql, [])
            .map_err(|e| ApplyError::Execute {
                statement_index: i,
                sql: stmt.sql.clone(),
                message: e.to_string(),
            })? as u64;
        rows_affected += rows;
        if rows == 0 {
            unmatched += 1;
        }
    }

    tx.commit().map_err(|e| ApplyError::Transaction {
        message: e.to_string(),
    })?;

    Ok(ApplyResult {
        statements_applied: plan.statements.len(),
        rows_affected,
        unmatched_statements: unmatched,
    })
}

/// Generate DML from `buffer`, apply it, and **only on success** clear staging.
/// Column types come from the live DB, so a varchar holding the literal
/// string "NULL" is distinguished from SQL NULL (#2025).
pub fn apply_staging_sqlite(
    conn: &Connection,
    buffer: &mut StagingBuffer,
    table_name: &str,
    schema: Option<&str>,
) -> Result<ApplyResult, ApplyError> {
    let types = fetch_sqlite_column_types(conn, table_name, schema)?;
    apply_staging_with(
        buffer,
        SqlDialect::Sqlite,
        table_name,
        schema,
        &types,
        |plan| apply_plan_sqlite(conn, plan),
    )
}

/// Execute every statement in `plan` atomically on a Postgres pool.
pub fn apply_plan_postgres(
    pool: &PgPool,
    plan: &TableMutationPlan,
) -> Result<ApplyResult, ApplyError> {
    if !matches!(plan.dialect, SqlDialect::Postgres) {
        return Err(ApplyError::DialectMismatch {
            expected: "postgres".into(),
            got: dialect_name(plan.dialect).into(),
        });
    }
    if plan.is_empty() {
        return Err(ApplyError::EmptyPlan);
    }

    // #2267: the hand-off future must be Send + 'static — the pool handle
    // (an Arc clone) and the plan are owned for the transaction's lifetime.
    let pool = pool.clone();
    let plan = plan.clone();
    runtime::block_on_handed_off(async move {
        let mut tx = pool.begin().await.map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
        let mut rows_affected: u64 = 0;
        let mut unmatched = 0usize;
        for (i, stmt) in plan.statements.iter().enumerate() {
            let rows = sqlx::query(AssertSqlSafe(stmt.sql.as_str()))
                .execute(&mut *tx)
                .await
                .map_err(|e| ApplyError::Execute {
                    statement_index: i,
                    sql: stmt.sql.clone(),
                    message: e.to_string(),
                })?
                .rows_affected();
            rows_affected += rows;
            if rows == 0 {
                unmatched += 1;
            }
        }
        tx.commit().await.map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
        Ok(ApplyResult {
            statements_applied: plan.statements.len(),
            rows_affected,
            unmatched_statements: unmatched,
        })
    })
}

/// Generate + apply on Postgres; clear staging only on success.
pub fn apply_staging_postgres(
    pool: &PgPool,
    buffer: &mut StagingBuffer,
    table_name: &str,
    schema: Option<&str>,
) -> Result<ApplyResult, ApplyError> {
    let types = fetch_pg_column_types(pool, table_name, schema)?;
    apply_staging_with(
        buffer,
        SqlDialect::Postgres,
        table_name,
        schema,
        &types,
        |plan| apply_plan_postgres(pool, plan),
    )
}

/// Execute every statement in `plan` atomically on a MySQL pool.
pub fn apply_plan_mysql(
    pool: &MySqlPool,
    plan: &TableMutationPlan,
) -> Result<ApplyResult, ApplyError> {
    if !matches!(plan.dialect, SqlDialect::Mysql) {
        return Err(ApplyError::DialectMismatch {
            expected: "mysql".into(),
            got: dialect_name(plan.dialect).into(),
        });
    }
    if plan.is_empty() {
        return Err(ApplyError::EmptyPlan);
    }

    // #2267: the hand-off future must be Send + 'static — the pool handle
    // (an Arc clone) and the plan are owned for the transaction's lifetime.
    let pool = pool.clone();
    let plan = plan.clone();
    runtime::block_on_handed_off(async move {
        let mut tx = pool.begin().await.map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
        let mut rows_affected: u64 = 0;
        let mut unmatched = 0usize;
        for (i, stmt) in plan.statements.iter().enumerate() {
            let rows = sqlx::query(AssertSqlSafe(stmt.sql.as_str()))
                .execute(&mut *tx)
                .await
                .map_err(|e| ApplyError::Execute {
                    statement_index: i,
                    sql: stmt.sql.clone(),
                    message: e.to_string(),
                })?
                .rows_affected();
            rows_affected += rows;
            if rows == 0 {
                unmatched += 1;
            }
        }
        tx.commit().await.map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
        Ok(ApplyResult {
            statements_applied: plan.statements.len(),
            rows_affected,
            unmatched_statements: unmatched,
        })
    })
}

/// Generate + apply on MySQL; clear staging only on success.
pub fn apply_staging_mysql(
    pool: &MySqlPool,
    buffer: &mut StagingBuffer,
    table_name: &str,
    schema: Option<&str>,
) -> Result<ApplyResult, ApplyError> {
    let types = fetch_mysql_column_types(pool, table_name, schema)?;
    apply_staging_with(
        buffer,
        SqlDialect::Mysql,
        table_name,
        schema,
        &types,
        |plan| apply_plan_mysql(pool, plan),
    )
}

/* ------------------------------------------------------------------ */
/* #2087 — the DML preview dialog: generate WITHOUT applying, and     */
/* execute the dialog's (possibly edited) statements verbatim.        */
/* ------------------------------------------------------------------ */

/// Generate the plan for the preview dialog — the SAME generation + typing
/// guard as the apply path, so what the dialog shows is what apply would
/// produce. The buffer is the request's fresh IPC copy, so
/// `apply_staging_with`'s success-side `revert_all` touches nothing the UI
/// owns.
pub fn preview_staging_sqlite(
    conn: &Connection,
    buffer: &mut StagingBuffer,
    table_name: &str,
    schema: Option<&str>,
) -> Result<TableMutationPlan, ApplyError> {
    let types = fetch_sqlite_column_types(conn, table_name, schema)?;
    apply_staging_with(
        buffer,
        SqlDialect::Sqlite,
        table_name,
        schema,
        &types,
        |plan| Ok(plan.clone()),
    )
}

/// Postgres flavour of [`preview_staging_sqlite`].
pub fn preview_staging_postgres(
    pool: &PgPool,
    buffer: &mut StagingBuffer,
    table_name: &str,
    schema: Option<&str>,
) -> Result<TableMutationPlan, ApplyError> {
    let types = fetch_pg_column_types(pool, table_name, schema)?;
    apply_staging_with(
        buffer,
        SqlDialect::Postgres,
        table_name,
        schema,
        &types,
        |plan| Ok(plan.clone()),
    )
}

/// MySQL flavour of [`preview_staging_sqlite`].
pub fn preview_staging_mysql(
    pool: &MySqlPool,
    buffer: &mut StagingBuffer,
    table_name: &str,
    schema: Option<&str>,
) -> Result<TableMutationPlan, ApplyError> {
    let types = fetch_mysql_column_types(pool, table_name, schema)?;
    apply_staging_with(
        buffer,
        SqlDialect::Mysql,
        table_name,
        schema,
        &types,
        |plan| Ok(plan.clone()),
    )
}

/// Execute the dialog's statements — possibly EDITED (#2087) — in one
/// transaction, SQLite. The wrapper keywords (BEGIN/COMMIT) are the
/// frontend splitter's to drop; the transaction here is atomic.
pub fn apply_script_sqlite(
    conn: &Connection,
    statements: &[String],
) -> Result<ApplyResult, ApplyError> {
    if statements.is_empty() {
        return Err(ApplyError::EmptyPlan);
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
    let mut rows_affected: u64 = 0;
    let mut unmatched = 0usize;
    for (i, stmt) in statements.iter().enumerate() {
        let rows = tx
            .execute(stmt, [])
            .map_err(|e| ApplyError::Execute {
                statement_index: i,
                sql: stmt.clone(),
                message: e.to_string(),
            })? as u64;
        rows_affected += rows;
        if rows == 0 {
            unmatched += 1;
        }
    }
    tx.commit().map_err(|e| ApplyError::Transaction {
        message: e.to_string(),
    })?;
    Ok(ApplyResult {
        statements_applied: statements.len(),
        rows_affected,
        unmatched_statements: unmatched,
    })
}

/// [`apply_script_sqlite`] on a Postgres pool.
pub fn apply_script_postgres(
    pool: &PgPool,
    statements: &[String],
) -> Result<ApplyResult, ApplyError> {
    if statements.is_empty() {
        return Err(ApplyError::EmptyPlan);
    }
    let pool = pool.clone();
    let statements = statements.to_vec();
    runtime::block_on_handed_off(async move {
        let mut tx = pool.begin().await.map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
        let mut rows_affected: u64 = 0;
        let mut unmatched = 0usize;
        for (i, stmt) in statements.iter().enumerate() {
            let rows = sqlx::query(AssertSqlSafe(stmt.as_str()))
                .execute(&mut *tx)
                .await
                .map_err(|e| ApplyError::Execute {
                    statement_index: i,
                    sql: stmt.clone(),
                    message: e.to_string(),
                })?
                .rows_affected();
            rows_affected += rows;
            if rows == 0 {
                unmatched += 1;
            }
        }
        tx.commit().await.map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
        Ok(ApplyResult {
            statements_applied: statements.len(),
            rows_affected,
            unmatched_statements: unmatched,
        })
    })
}

/// [`apply_script_sqlite`] on a MySQL pool.
pub fn apply_script_mysql(
    pool: &MySqlPool,
    statements: &[String],
) -> Result<ApplyResult, ApplyError> {
    if statements.is_empty() {
        return Err(ApplyError::EmptyPlan);
    }
    let pool = pool.clone();
    let statements = statements.to_vec();
    runtime::block_on_handed_off(async move {
        let mut tx = pool.begin().await.map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
        let mut rows_affected: u64 = 0;
        let mut unmatched = 0usize;
        for (i, stmt) in statements.iter().enumerate() {
            let rows = sqlx::query(AssertSqlSafe(stmt.as_str()))
                .execute(&mut *tx)
                .await
                .map_err(|e| ApplyError::Execute {
                    statement_index: i,
                    sql: stmt.clone(),
                    message: e.to_string(),
                })?
                .rows_affected();
            rows_affected += rows;
            if rows == 0 {
                unmatched += 1;
            }
        }
        tx.commit().await.map_err(|e| ApplyError::Transaction {
            message: e.to_string(),
        })?;
        Ok(ApplyResult {
            statements_applied: statements.len(),
            rows_affected,
            unmatched_statements: unmatched,
        })
    })
}

/// An empty lookup means the table is not at the fetched location (renamed,
/// dropped, or schema mismatch). Generating untyped then would silently
/// resurrect the literal-"NULL" bug — fail loudly instead (#2025 review).
fn require_found(types: ColumnTypes, table_name: &str) -> Result<ColumnTypes, ApplyError> {
    if types.is_empty() {
        return Err(ApplyError::Metadata {
            message: format!("no column types for table {table_name:?} — gone or schema mismatch"),
        });
    }
    Ok(types)
}

fn fetch_sqlite_column_types(
    conn: &Connection,
    table_name: &str,
    schema: Option<&str>,
) -> Result<ColumnTypes, ApplyError> {
    // pragma_table_info is a table-valued function; an attached schema
    // qualifies the function (`s.pragma_table_info(?)`) — the 'schema.table'
    // argument form returns nothing.
    let source = match schema {
        Some(s) => format!(
            "{}.pragma_table_info(?)",
            quote_identifier(s, SqlDialect::Sqlite)
        ),
        None => "pragma_table_info(?)".to_string(),
    };
    let mut stmt = conn
        .prepare(&format!("SELECT name, type FROM {source}"))
        .map_err(|e| ApplyError::Metadata {
            message: e.to_string(),
        })?;
    let rows = stmt
        .query_map([table_name], |r| {
            let name: String = r.get(0)?;
            let dt: Option<String> = r.get(1)?;
            Ok((name, dt.unwrap_or_default()))
        })
        .map_err(|e| ApplyError::Metadata {
            message: e.to_string(),
        })?;
    let mut out = ColumnTypes::new();
    for row in rows {
        let (name, dt) = row.map_err(|e| ApplyError::Metadata {
            message: e.to_string(),
        })?;
        out.insert(name, dt);
    }
    require_found(out, table_name)
}

fn fetch_pg_column_types(
    pool: &PgPool,
    table_name: &str,
    schema: Option<&str>,
) -> Result<ColumnTypes, ApplyError> {
    // #2267: the hand-off future must be Send + 'static — the pool handle
    // (an Arc clone) and the query parameters are owned for the read.
    let pool = pool.clone();
    let table_name = table_name.to_owned();
    let schema = schema.map(str::to_owned);
    runtime::block_on_handed_off(async move {
        let rows = sqlx::query(
            "SELECT a.attname AS name, \
                    format_type(a.atttypid, a.atttypmod) AS dt \
             FROM pg_attribute a \
             JOIN pg_class c ON c.oid = a.attrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE c.relname = $1 \
               AND n.nspname = COALESCE($2, current_schema()) \
               AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum",
        )
        .bind(&table_name)
        .bind(schema)
        .fetch_all(&pool)
        .await
        .map_err(|e| ApplyError::Metadata {
            message: e.to_string(),
        })?;
        let mut out = ColumnTypes::new();
        for r in rows {
            let name: String = r.get("name");
            let dt: String = r.get("dt");
            out.insert(name, dt);
        }
        require_found(out, &table_name)
    })
}

fn fetch_mysql_column_types(
    pool: &MySqlPool,
    table_name: &str,
    schema: Option<&str>,
) -> Result<ColumnTypes, ApplyError> {
    // #2267: the hand-off future must be Send + 'static — the pool handle
    // (an Arc clone) and the query parameters are owned for the read.
    let pool = pool.clone();
    let table_name = table_name.to_owned();
    let schema = schema.map(str::to_owned);
    runtime::block_on_handed_off(async move {
        let rows = sqlx::query(
            // #2546: COLUMN_TYPE (not DATA_TYPE) — it keeps the length so
            // `tinyint(1)` can match is_bool_type's tinyint(1) branch, the
            // same convention mysql_erd / mysql_object_tree use.
            "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS dt \
             FROM information_schema.COLUMNS \
             WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE()) \
             ORDER BY ORDINAL_POSITION",
        )
        .bind(&table_name)
        .bind(schema)
        .fetch_all(&pool)
        .await
        .map_err(|e| ApplyError::Metadata {
            message: e.to_string(),
        })?;
        let mut out = ColumnTypes::new();
        for r in rows {
            // #2268: information_schema strings arrive as VARBINARY/BLOB —
            // the shared tolerant decode, mapped into ApplyError like the
            // driver errors above.
            let name = decode_text(&r, 0).map_err(|e| ApplyError::Metadata {
                message: e.to_string(),
            })?;
            let dt = decode_text(&r, 1).map_err(|e| ApplyError::Metadata {
                message: e.to_string(),
            })?;
            // #2268 review: the lossy fallback can collapse two distinct
            // byte names onto one decoded key — fail loudly instead of
            // silently typing one column with another's metadata (#2025).
            if out.contains_key(&name) {
                return Err(ApplyError::Metadata {
                    message: format!(
                        "column {name:?} decoded twice in {table_name} — \
                         distinct VARBINARY names collapsed onto one key"
                    ),
                });
            }
            out.insert(name, dt);
        }
        require_found(out, &table_name)
    })
}

fn apply_staging_with<T>(
    buffer: &mut StagingBuffer,
    dialect: SqlDialect,
    table_name: &str,
    schema: Option<&str>,
    column_types: &ColumnTypes,
    apply: impl FnOnce(&TableMutationPlan) -> Result<T, ApplyError>,
) -> Result<T, ApplyError> {
    let input = GeneratePlanInput {
        dialect,
        table_name,
        schema,
        columns: buffer.columns(),
        primary_keys: buffer.primary_keys(),
        original_rows: buffer.original_rows(),
        modified_cells: buffer.modified_cells(),
        inserted_rows: buffer.inserted_rows(),
        deleted_row_indices: buffer.deleted_row_indices(),
        column_data_types: Some(column_types),
        column_meta: None,
    };
    // Typing guard, scoped to the columns the plan actually types
    // (#2187 review): an untouched typeless column (bare SQLite, an
    // expression alias) must not block the apply; one that produces a
    // literal must not degrade silently. EmptyPlan stays the first outcome
    // for a clean buffer.
    let untyped = untyped_plan_columns(&input);
    let plan = generate_plan(input);
    if plan.is_empty() {
        return Err(ApplyError::EmptyPlan);
    }
    if !untyped.is_empty() {
        return Err(ApplyError::Metadata {
            message: format!(
                "no declared type for column(s) {} — the plan would lose its typing",
                untyped.join(", ")
            ),
        });
    }
    let result = apply(&plan)?;
    buffer.revert_all();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::staging::{StagedRowStatus, StagingBuffer, NULL_SENTINEL};
    use rusqlite::Connection;

    fn open_users_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE users (
              id INTEGER PRIMARY KEY,
              name TEXT NOT NULL,
              email TEXT
            );
            INSERT INTO users (id, name, email) VALUES
              (1, 'Alice', 'alice@test.com'),
              (2, 'Bob', 'bob@test.com'),
              (3, 'Charlie', 'charlie@test.com');
            "#,
        )
        .unwrap();
        conn
    }

    fn load_buffer(conn: &Connection) -> StagingBuffer {
        let mut stmt = conn
            .prepare("SELECT id, name, email FROM users ORDER BY id")
            .unwrap();
        let rows: Vec<Vec<String>> = stmt
            .query_map([], |r| {
                Ok(vec![
                    r.get::<_, i64>(0)?.to_string(),
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?
                        .unwrap_or_else(|| "NULL".into()),
                ])
            })
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        StagingBuffer::new(["id", "name", "email"], rows, ["id"])
    }

    fn read_users(conn: &Connection) -> Vec<(i64, String, Option<String>)> {
        let mut stmt = conn
            .prepare("SELECT id, name, email FROM users ORDER BY id")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    /// E2E: stage update + insert + delete → generate → apply → DB matches.
    #[test]
    fn e2e_stage_generate_apply_clears_buffer_on_success() {
        let conn = open_users_db();
        let mut buf = load_buffer(&conn);

        buf.set_cell(0, 1, "Alice Cooper");
        buf.toggle_delete_row(1); // Bob
        buf.add_row(Some(vec![
            "4".into(),
            "Diana".into(),
            "diana@test.com".into(),
        ]));
        assert!(buf.is_dirty());
        assert_eq!(buf.change_count(), 3);

        let result = apply_staging_sqlite(&conn, &mut buf, "users", None).unwrap();
        assert_eq!(result.statements_applied, 3);
        assert_eq!(result.rows_affected, 3); // update + delete + insert, each 1 row
        assert_eq!(result.unmatched_statements, 0);
        assert!(!buf.is_dirty());
        assert_eq!(buf.total_row_count(), 3); // reverted to original snapshot length
        assert_eq!(buf.row_status(0), StagedRowStatus::Unchanged);

        let users = read_users(&conn);
        assert_eq!(
            users,
            vec![
                (1, "Alice Cooper".into(), Some("alice@test.com".into())),
                (3, "Charlie".into(), Some("charlie@test.com".into())),
                (4, "Diana".into(), Some("diana@test.com".into())),
            ]
        );
    }

    /// E2E: failed statement rolls back DB and leaves staging dirty.
    #[test]
    fn e2e_apply_failure_rolls_back_and_keeps_staging() {
        let conn = open_users_db();
        let mut buf = load_buffer(&conn);
        buf.set_cell(0, 1, "Alice Updated");

        // Force a plan that will fail: insert with duplicate primary key.
        buf.add_row(Some(vec![
            "1".into(), // duplicate id
            "Dup".into(),
            "dup@test.com".into(),
        ]));
        assert!(buf.is_dirty());

        let err = apply_staging_sqlite(&conn, &mut buf, "users", None).unwrap_err();
        assert!(
            matches!(err, ApplyError::Execute { .. }),
            "expected Execute, got {err:?}"
        );
        assert!(buf.is_dirty(), "staging must stay intact after failure");
        assert_eq!(buf.get_cell_value(0, 1), "Alice Updated");
        assert_eq!(buf.inserted_row_count(), 1);

        // DB unchanged (Bob still there, Alice not renamed).
        let users = read_users(&conn);
        assert_eq!(
            users,
            vec![
                (1, "Alice".into(), Some("alice@test.com".into())),
                (2, "Bob".into(), Some("bob@test.com".into())),
                (3, "Charlie".into(), Some("charlie@test.com".into())),
            ]
        );
    }

    #[test]
    fn e2e_empty_plan_errors_without_touching_db() {
        let conn = open_users_db();
        let mut buf = load_buffer(&conn);
        let err = apply_staging_sqlite(&conn, &mut buf, "users", None).unwrap_err();
        assert_eq!(err, ApplyError::EmptyPlan);
        assert_eq!(read_users(&conn).len(), 3);
    }

    #[test]
    fn e2e_set_null_and_conditional_update_only() {
        let conn = open_users_db();
        let mut buf = load_buffer(&conn);
        buf.set_cell_null(2, 2); // Charlie email → NULL

        let result = apply_staging_sqlite(&conn, &mut buf, "users", None).unwrap();
        assert_eq!(result.statements_applied, 1);
        assert!(!buf.is_dirty());

        let users = read_users(&conn);
        assert_eq!(users[2], (3, "Charlie".into(), None));
    }

    /// #2545: a row deleted concurrently between the grid's load and the
    /// save makes the UPDATE's WHERE match nothing — the wire carries the
    /// summed rowcount, so a silent 0-row apply is visible to the caller
    /// instead of hiding behind `statements_applied`.
    #[test]
    fn e2e_zero_row_match_reports_rows_affected() {
        let conn = open_users_db();
        let mut buf = load_buffer(&conn);
        buf.set_cell(1, 1, "Bobby"); // Bob's row
        conn.execute("DELETE FROM users WHERE id = 2", []).unwrap();

        let result = apply_staging_sqlite(&conn, &mut buf, "users", None).unwrap();
        assert_eq!(result.statements_applied, 1);
        assert_eq!(result.rows_affected, 0);
        assert_eq!(result.unmatched_statements, 1);
    }

    /// #2545 review: the summed rowcount hides a PARTIAL miss — one
    /// statement among several still totals > 0. The per-statement count
    /// is what the caller gates on.
    #[test]
    fn e2e_partial_miss_counts_unmatched_statements() {
        let conn = open_users_db();
        let mut buf = load_buffer(&conn);
        buf.set_cell(0, 1, "Alice Cooper"); // id = 1 — still there
        buf.set_cell(1, 1, "Bobby"); // id = 2 — deleted concurrently
        conn.execute("DELETE FROM users WHERE id = 2", []).unwrap();

        let result = apply_staging_sqlite(&conn, &mut buf, "users", None).unwrap();
        assert_eq!(result.statements_applied, 2);
        assert_eq!(result.rows_affected, 1); // the sum would pass a 0-gate…
        assert_eq!(result.unmatched_statements, 1); // …this count does not
    }

    /// #2025: a varchar column holding the literal string "NULL" survives
    /// apply — the apply path now reads column types from the live DB, so
    /// the generator quotes 'NULL' in the WHERE clause and in INSERT instead
    /// of collapsing it with SQL NULL.
    #[test]
    fn e2e_literal_null_string_survives_apply() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE notes (note TEXT, rank INTEGER);
            INSERT INTO notes VALUES ('NULL', 1), (NULL, 2);
            "#,
        )
        .unwrap();

        let mut stmt = conn
            .prepare("SELECT note, rank FROM notes ORDER BY rank")
            .unwrap();
        let rows: Vec<Vec<String>> = stmt
            .query_map([], |r| {
                Ok(vec![
                    r.get::<_, Option<String>>(0)?
                        .unwrap_or_else(|| NULL_SENTINEL.into()),
                    r.get::<_, i64>(1)?.to_string(),
                ])
            })
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        // No primary keys → the WHERE clause falls back to every column.
        let mut buf = StagingBuffer::new(["note", "rank"], rows, Vec::<String>::new());
        buf.toggle_delete_row(0); // the literal "NULL" string row
        buf.add_row(Some(vec!["NULL".into(), "3".into()]));

        let result = apply_staging_sqlite(&conn, &mut buf, "notes", None).unwrap();
        assert_eq!(result.statements_applied, 2);

        let left: Vec<(Option<String>, i64)> = {
            let mut stmt = conn
                .prepare("SELECT note, rank FROM notes ORDER BY rank")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };
        // The string "NULL" was deleted exactly, the true-NULL row untouched,
        // and the fresh row kept 'NULL' as a string.
        assert_eq!(left, vec![(None, 2), (Some("NULL".into()), 3)]);
    }

    /// #2025 review: a typeless column (bare SQLite) misses the per-column
    /// guard — the error names the column instead of generating untyped.
    #[test]
    fn e2e_typeless_column_errors() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE t (x, y INTEGER);")
            .unwrap();
        let rows = vec![vec!["a".to_string(), "1".to_string()]];
        let mut buf = StagingBuffer::new(["x", "y"], rows, Vec::<String>::new());
        buf.set_cell(0, 0, "b");
        let err = apply_staging_sqlite(&conn, &mut buf, "t", None).unwrap_err();
        match err {
            ApplyError::Metadata { message } => {
                assert!(message.contains('x'), "unexpected: {message}");
            }
            other => panic!("expected Metadata, got {other:?}"),
        }
    }

    /// #2187 review: a clean buffer still yields EmptyPlan — the typing
    /// guard only fires for plans that actually type a column.
    #[test]
    fn e2e_clean_buffer_empty_plan_wins_over_typeless() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE t (x, y INTEGER);")
            .unwrap();
        let rows = vec![vec!["a".to_string(), "1".to_string()]];
        let mut buf = StagingBuffer::new(["x", "y"], rows, Vec::<String>::new());
        let err = apply_staging_sqlite(&conn, &mut buf, "t", None).unwrap_err();
        assert_eq!(err, ApplyError::EmptyPlan);
    }

    /// #2187 review: the guard is scoped — a typeless column the plan never
    /// touches does not block an update that types other columns.
    #[test]
    fn e2e_untyped_column_outside_plan_is_allowed() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT, raw);
             INSERT INTO t VALUES (1, 'a', 'zzz');",
        )
        .unwrap();
        let rows = vec![vec!["1".to_string(), "a".to_string(), "zzz".to_string()]];
        let mut buf = StagingBuffer::new(["id", "note", "raw"], rows, ["id"]);
        buf.set_cell(0, 1, "b"); // note — typed TEXT; raw stays untouched
        let result = apply_staging_sqlite(&conn, &mut buf, "t", None).unwrap();
        assert_eq!(result.statements_applied, 1);
    }

    /// #2025 review: an empty type lookup (table gone / schema mismatch) is
    /// a loud Metadata error, not a silently untyped plan.
    #[test]
    fn e2e_missing_table_errors_not_untyped() {
        let conn = Connection::open_in_memory().unwrap();
        let mut buf = StagingBuffer::new(["a"], vec![vec!["1".to_string()]], ["a"]);
        buf.set_cell(0, 0, "2");
        let err = apply_staging_sqlite(&conn, &mut buf, "ghosts", None).unwrap_err();
        match err {
            ApplyError::Metadata { message } => {
                assert!(message.contains("ghosts"), "unexpected: {message}");
            }
            other => panic!("expected Metadata, got {other:?}"),
        }
    }

    /* ---------------------------------------------------------------- */
    /* #2087 — the DML preview dialog's generation + the edited-script     */
    /* apply.                                                              */
    /* ---------------------------------------------------------------- */

    /// The preview plan is the apply's plan, minus the apply: the same
    /// typed UPDATE inside a BEGIN…COMMIT script. (`apply_staging_with`'s
    /// success-side revert touches the request's fresh copy — the UI's
    /// buffer is untouched by the round trip.)
    #[test]
    fn preview_generates_the_dialog_plan() {
        let conn = open_users_db();
        let mut buf = load_buffer(&conn);
        buf.set_cell(0, 1, "Ada");
        let plan = preview_staging_sqlite(&conn, &mut buf, "users", None).unwrap();
        assert_eq!(plan.statements.len(), 1);
        assert_eq!(plan.table_name, "users");
        assert!(plan.has_primary_key);
        assert_eq!(
            plan.to_transaction_sql(),
            "BEGIN TRANSACTION;\nUPDATE \"users\" SET \"name\" = 'Ada' WHERE \"id\" = 1;\nCOMMIT;\n"
        );
    }

    /// The apply executes the dialog's statements verbatim — the user's
    /// edit is what lands; the count is the statement count; a broken
    /// script fails loudly (the dialog stays open on it).
    #[test]
    fn script_apply_executes_the_edited_statements() {
        let conn = open_users_db();
        let ok = apply_script_sqlite(
            &conn,
            &[
                "UPDATE \"users\" SET \"name\" = 'Ada' WHERE \"id\" = 1".to_string(),
                "UPDATE \"users\" SET \"name\" = 'Bobby' WHERE \"id\" = 2".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(ok.statements_applied, 2);
        assert_eq!(ok.rows_affected, 2); // both WHEREs match one row each
        assert_eq!(ok.unmatched_statements, 0);
        let users = read_users(&conn);
        assert_eq!(users[0], (1, "Ada".into(), Some("alice@test.com".into())));
        assert_eq!(users[1], (2, "Bobby".into(), Some("bob@test.com".into())));

        let err = apply_script_sqlite(&conn, &["UPDATE ghosts SET x = 1".to_string()]).unwrap_err();
        assert!(matches!(err, ApplyError::Execute { .. }), "got {err:?}");

        assert_eq!(
            apply_script_sqlite(&conn, &[]).unwrap_err(),
            ApplyError::EmptyPlan
        );
    }
}
