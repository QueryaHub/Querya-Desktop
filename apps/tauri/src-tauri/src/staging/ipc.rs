//! IPC payload: rebuild a [`StagingBuffer`] from the frontend snapshot,
//! preview it as a DML plan, and apply — either the regenerated plan or
//! the dialog's edited statements (#2087).

use super::apply::{
    apply_script_mysql, apply_script_postgres, apply_script_sqlite, apply_staging_mysql,
    apply_staging_postgres, apply_staging_sqlite, preview_staging_mysql, preview_staging_postgres,
    preview_staging_sqlite, ApplyError, ApplyResult,
};
use super::dml::{SqlDialect, TableMutationPlan, TableMutationStatement};
use super::StagingBuffer;
use crate::connection::{
    runtime, ConnectionError, ConnectionId, ConnectionManager, ConnectionRegistry, DriverKind,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// One staged cell edit (JSON-friendly; Maps don't round-trip cleanly).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedCellEdit {
    pub row: usize,
    pub col: usize,
    pub value: String,
}

/// Frontend staging snapshot for apply (#1891).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagingApplyRequest {
    pub connection_id: ConnectionId,
    pub table_name: String,
    pub schema: Option<String>,
    /// #2109: the staged object's tree id — a db-scoped PG id routes the
    /// apply transaction to that database's pool instead of the
    /// connection's own database. Absent → the main pool (legacy paths).
    #[serde(default)]
    pub object_id: Option<String>,
    pub columns: Vec<String>,
    pub primary_keys: Vec<String>,
    /// Row count of the untouched baseline. The wire form is a delta
    /// (#2277): only the rows the plan reads — edited and deleted — carry
    /// values; a 5000-row table with three edits sends three rows.
    pub original_row_count: usize,
    pub original_rows_delta: Vec<OriginalRowDelta>,
    pub modified_cells: Vec<StagedCellEdit>,
    pub inserted_rows: Vec<Vec<String>>,
    pub deleted_row_indices: Vec<usize>,
    /// #2087: the DML preview dialog's EDITED statements — when present the
    /// apply executes THESE verbatim (one transaction) instead of
    /// regenerating the plan from the buffer. Absent → the plan path.
    #[serde(default)]
    pub script_statements: Option<Vec<String>>,
}

/// One baseline row the apply plan reads (edited or deleted).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginalRowDelta {
    pub row: usize,
    pub values: Vec<String>,
}

impl StagingApplyRequest {
    pub fn into_buffer(self) -> StagingBuffer {
        let mut original_rows: Vec<Vec<String>> = vec![Vec::new(); self.original_row_count];
        for delta in self.original_rows_delta {
            if delta.row < original_rows.len() {
                original_rows[delta.row] = delta.values;
            }
        }
        let mut buf = StagingBuffer::new(self.columns, original_rows, self.primary_keys);
        for edit in self.modified_cells {
            buf.set_cell(edit.row, edit.col, edit.value);
        }
        for row in self.inserted_rows {
            buf.add_row(Some(row));
        }
        let deleted: BTreeSet<usize> = self.deleted_row_indices.into_iter().collect();
        for idx in deleted {
            buf.toggle_delete_row(idx);
        }
        buf
    }
}

/// Apply staged edits on the live connection; clears buffer only on success (Rust side).
pub fn apply_staging_request(
    registry: &ConnectionRegistry,
    req: StagingApplyRequest,
) -> Result<ApplyResult, ConnectionError> {
    let id = req.connection_id.clone();
    let table = req.table_name.clone();
    let schema = req.schema.clone();
    // #2109: resolve the database BEFORE into_buffer consumes the request.
    let database = match req.object_id.as_deref() {
        Some(oid) => registry.database_for_object(&id, oid)?,
        None => None,
    };
    // #2087: the reviewed apply — the dialog's EDITED statements execute
    // verbatim (one transaction); the buffer is not read.
    if let Some(statements) = req.script_statements {
        return apply_script_request(registry, &id, database.as_deref(), &statements);
    }
    let mut buffer = req.into_buffer();

    let driver = registry
        .driver_of(&id)
        .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;

    let result = match driver {
        DriverKind::Sqlite => registry.with_sqlite(&id, |s| {
            s.with_connection(|conn| {
                apply_staging_sqlite(conn, &mut buffer, &table, schema.as_deref())
                    .map_err(map_apply_error)
            })
        }),
        DriverKind::Postgres => registry.with_postgres(&id, |s| {
            match database.as_deref() {
                // #2109: edits staged on a sibling-database table apply
                // through THAT database's pool — pool_for returns the main
                // pool when it IS the connected database. The pool lookup
                // is async (it may connect), so it rides the hand-off
                // future like the apply's own transaction already does.
                Some(db) => {
                    // #2267: the hand-off future must be Send + 'static —
                    // the session handle, the database name and the staged
                    // buffer are owned for the transaction's lifetime.
                    let session = s.clone_handle();
                    let db = db.to_owned();
                    let table = table.clone();
                    let schema = schema.clone();
                    runtime::block_on_handed_off(async move {
                        let pool = session.pool_for(&db).await?;
                        let mut buffer = buffer;
                        apply_staging_postgres(&pool, &mut buffer, &table, schema.as_deref())
                            .map_err(map_apply_error)
                    })
                }
                None => s.with_pool(|pool| {
                    apply_staging_postgres(pool, &mut buffer, &table, schema.as_deref())
                        .map_err(map_apply_error)
                }),
            }
        }),
        DriverKind::Mysql => registry.with_mysql(&id, |s| {
            s.with_pool(|pool| {
                apply_staging_mysql(pool, &mut buffer, &table, schema.as_deref())
                    .map_err(map_apply_error)
            })
        }),
        DriverKind::Redis => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Redis,
        }),
        DriverKind::Mongo => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Mongo,
        }),
        // Staging applies ride the built-in dialects; the driver-session
        // surface (db.mutate) serves extension drivers (#2375).
        DriverKind::Extension(id) => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Extension(id),
        }),
    }?;

    Ok(result)
}

fn map_apply_error(err: ApplyError) -> ConnectionError {
    ConnectionError::io(err.to_string())
}

/// The DML preview dialog's plan payload (#2087) — camelCase over IPC.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagingPreview {
    pub dialect: SqlDialect,
    pub table_name: String,
    pub schema: Option<String>,
    pub statements: Vec<TableMutationStatement>,
    pub has_primary_key: bool,
    /// The BEGIN…COMMIT script the dialog pre-fills its editor with.
    pub transaction_sql: String,
}

impl StagingPreview {
    fn from_plan(plan: &TableMutationPlan) -> Self {
        Self {
            dialect: plan.dialect,
            table_name: plan.table_name.clone(),
            schema: plan.schema.clone(),
            statements: plan.statements.clone(),
            has_primary_key: plan.has_primary_key,
            transaction_sql: plan.to_transaction_sql(),
        }
    }
}

/// Generate the preview plan WITHOUT applying (#2087) — the same request
/// wire, database routing and typing guard as [`apply_staging_request`], so
/// what the dialog shows is what a pristine confirm would apply.
pub fn preview_staging_request(
    registry: &ConnectionRegistry,
    req: StagingApplyRequest,
) -> Result<StagingPreview, ConnectionError> {
    let id = req.connection_id.clone();
    let table = req.table_name.clone();
    let schema = req.schema.clone();
    let database = match req.object_id.as_deref() {
        Some(oid) => registry.database_for_object(&id, oid)?,
        None => None,
    };
    let mut buffer = req.into_buffer();

    let driver = registry
        .driver_of(&id)
        .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;

    let plan = match driver {
        DriverKind::Sqlite => registry.with_sqlite(&id, |s| {
            s.with_connection(|conn| {
                preview_staging_sqlite(conn, &mut buffer, &table, schema.as_deref())
                    .map_err(map_apply_error)
            })
        }),
        DriverKind::Postgres => registry.with_postgres(&id, |s| match database.as_deref() {
            Some(db) => {
                let session = s.clone_handle();
                let db = db.to_owned();
                let table = table.clone();
                let schema = schema.clone();
                runtime::block_on_handed_off(async move {
                    let pool = session.pool_for(&db).await?;
                    let mut buffer = buffer;
                    preview_staging_postgres(&pool, &mut buffer, &table, schema.as_deref())
                        .map_err(map_apply_error)
                })
            }
            None => s.with_pool(|pool| {
                preview_staging_postgres(pool, &mut buffer, &table, schema.as_deref())
                    .map_err(map_apply_error)
            }),
        }),
        DriverKind::Mysql => registry.with_mysql(&id, |s| {
            s.with_pool(|pool| {
                preview_staging_mysql(pool, &mut buffer, &table, schema.as_deref())
                    .map_err(map_apply_error)
            })
        }),
        DriverKind::Redis => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Redis,
        }),
        DriverKind::Mongo => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Mongo,
        }),
        DriverKind::Extension(eid) => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Extension(eid),
        }),
    }?;

    Ok(StagingPreview::from_plan(&plan))
}

/// Route the dialog's statements to the connection's driver (#2087) — the
/// same pool / database resolution the buffer apply rides.
fn apply_script_request(
    registry: &ConnectionRegistry,
    id: &ConnectionId,
    database: Option<&str>,
    statements: &[String],
) -> Result<ApplyResult, ConnectionError> {
    let driver = registry
        .driver_of(id)
        .ok_or_else(|| ConnectionError::NotFound { id: id.clone() })?;
    match driver {
        DriverKind::Sqlite => registry.with_sqlite(id, |s| {
            s.with_connection(|conn| apply_script_sqlite(conn, statements).map_err(map_apply_error))
        }),
        DriverKind::Postgres => registry.with_postgres(id, |s| match database {
            Some(db) => {
                let session = s.clone_handle();
                let db = db.to_owned();
                let statements = statements.to_vec();
                runtime::block_on_handed_off(async move {
                    let pool = session.pool_for(&db).await?;
                    apply_script_postgres(&pool, &statements).map_err(map_apply_error)
                })
            }
            None => {
                s.with_pool(|pool| apply_script_postgres(pool, statements).map_err(map_apply_error))
            }
        }),
        DriverKind::Mysql => registry.with_mysql(id, |s| {
            s.with_pool(|pool| apply_script_mysql(pool, statements).map_err(map_apply_error))
        }),
        DriverKind::Redis => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Redis,
        }),
        DriverKind::Mongo => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Mongo,
        }),
        DriverKind::Extension(eid) => Err(ConnectionError::UnsupportedDriver {
            driver: DriverKind::Extension(eid),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::staging::dml::generate_plan;
    use crate::staging::dml::GeneratePlanInput;
    use crate::staging::dml::SqlDialect;
    use crate::staging::dml::TableMutationPlan;

    fn edits() -> Vec<OriginalRowDelta> {
        // The rows the plan reads: the edited row (1) and the deleted row (2).
        vec![
            OriginalRowDelta {
                row: 1,
                values: vec!["2".to_string(), "bob".to_string()],
            },
            OriginalRowDelta {
                row: 2,
                values: vec!["3".to_string(), "carol".to_string()],
            },
        ]
    }

    fn request(original: Vec<Vec<String>>, delta: Vec<OriginalRowDelta>) -> StagingApplyRequest {
        StagingApplyRequest {
            connection_id: ConnectionId::new(),
            table_name: "users".into(),
            schema: None,
            object_id: None,
            columns: vec!["id".into(), "name".into()],
            primary_keys: vec!["id".into()],
            original_row_count: original.len(),
            original_rows_delta: delta,
            modified_cells: vec![StagedCellEdit {
                row: 1,
                col: 1,
                value: "renamed".into(),
            }],
            inserted_rows: vec![],
            deleted_row_indices: vec![2],
            script_statements: None,
        }
    }

    fn plan(buffer: &StagingBuffer) -> TableMutationPlan {
        generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Sqlite,
            table_name: "users",
            schema: None,
            columns: buffer.columns(),
            primary_keys: buffer.primary_keys(),
            original_rows: buffer.original_rows(),
            modified_cells: buffer.modified_cells(),
            inserted_rows: buffer.inserted_rows(),
            deleted_row_indices: buffer.deleted_row_indices(),
            column_data_types: None,
            column_meta: None,
        })
    }

    /// #2277: a sparse delta and the full baseline produce the same plan —
    /// the wire only carries the rows the plan reads.
    #[test]
    fn sparse_delta_plan_matches_full_baseline() {
        let original = vec![
            vec!["1".to_string(), "alice".to_string()],
            vec!["2".to_string(), "bob".to_string()],
            vec!["3".to_string(), "carol".to_string()],
            vec!["4".to_string(), "dave".to_string()],
        ];
        let full_rows: Vec<OriginalRowDelta> = original
            .iter()
            .enumerate()
            .map(|(row, values)| OriginalRowDelta {
                row,
                values: values.clone(),
            })
            .collect();
        let sparse = plan(&request(original.clone(), edits()).into_buffer());
        let full = plan(&request(original.clone(), full_rows).into_buffer());
        assert_eq!(sparse, full);

        // Untouched rows are empty on the sparse buffer; read rows survive.
        let buffer = request(original, edits()).into_buffer();
        assert_eq!(buffer.original_rows()[0], Vec::<String>::new());
        assert_eq!(buffer.original_rows()[3], Vec::<String>::new());
        assert_eq!(
            buffer.original_rows()[1],
            vec!["2".to_string(), "bob".to_string()]
        );
    }
}
