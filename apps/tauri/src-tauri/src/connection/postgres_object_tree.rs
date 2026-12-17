//! Postgres object tree: databases → schemas → folders → objects
//! (Flutter pg tree parity, #2109).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::introspect::{ColumnMeta, TableSchema};
use super::object_tree::{
    column_id, database_id, db_tool_id, folder_id, named_object_id, parse_object_id,
    relation_child_id, relation_id, schema_id, schemas_folder_id, DbToolKind, ObjectTreeProvider,
    ParsedObjectId, SchemaFolderKind, SqlObjectKind, SqlObjectNode,
};
use super::postgres::PostgresSession;
use super::runtime;
use sqlx::{AssertSqlSafe, Row};
use std::fmt::Display;
use std::sync::Arc;

const DRIVER: DriverKind = DriverKind::Postgres;

fn postgres_err(e: impl Display) -> ConnectionError {
    ConnectionError::driver(DriverKind::Postgres, e.to_string())
}

/// #2109 review — the "Schemas (N)" group row's label, three outcomes
/// (Flutter renders `_PgSchemasNode` only when the schema list is
/// NON-EMPTY: connections_panel_pg_tree.dart:189 `if (_schemas.isNotEmpty)`):
/// - `Ok(0)` → `None` — the group row is skipped entirely.
/// - `Ok(n>0)` → `Some("Schemas (n)")` — the count rides the label.
/// - `Err(_)` → `Some("Schemas")` — the degraded label from the previous
///   review round: a denied CONNECT still leaves the group alive and its
///   expansion surfaces the error with the Retry, instead of failing the
///   whole child list around the tool rows.
fn schemas_group_label(count: ConnectionResult<i64>) -> Option<String> {
    match count {
        Ok(0) => None,
        Ok(n) => Some(format!("Schemas ({n})")),
        Err(_) => Some("Schemas".to_owned()),
    }
}

pub struct PostgresObjectTree {
    session: PostgresSession,
}

/// relkind values a tree relation kind expands to (#2282 review: a table
/// and a view can share one schema+name — the node's kind picks the right
/// relation instead of merging both attribute lists).
fn relation_kinds(kind: SqlObjectKind) -> Vec<String> {
    match kind {
        SqlObjectKind::Table => vec!["r".to_string(), "p".to_string()],
        SqlObjectKind::View => vec!["v".to_string()],
        SqlObjectKind::MaterializedView => vec!["m".to_string()],
        _ => vec![
            "r".to_string(),
            "p".to_string(),
            "v".to_string(),
            "m".to_string(),
        ],
    }
}

impl PostgresObjectTree {
    pub fn new(session: PostgresSession) -> Self {
        Self { session }
    }

    /// #2109: resolve the database a query runs in and clone the session
    /// handle for the hand-off future. PG ids are always db-scoped; the
    /// fallback keeps the connected database for legacy callers.
    fn db_of(&self, database: Option<&str>) -> (PostgresSession, String) {
        let db = database.unwrap_or(self.session.database()).to_owned();
        let session = self.session.clone_handle();
        (session, db)
    }
}

impl ObjectTreeProvider for PostgresObjectTree {
    fn list_children(&self, parent_id: Option<&str>) -> ConnectionResult<Vec<SqlObjectNode>> {
        match parent_id {
            None => self.list_databases(),
            Some(pid) => match parse_object_id(pid)? {
                ParsedObjectId::Database { database, .. } => self.list_database_children(&database),
                ParsedObjectId::DbTool { .. } => Ok(vec![]),
                ParsedObjectId::SchemasFolder { database, .. } => {
                    self.list_schemas(Some(&database))
                }
                ParsedObjectId::Schema {
                    database, schema, ..
                } => self.list_schema_folders(database.as_deref(), &schema),
                ParsedObjectId::Folder {
                    database,
                    schema,
                    folder,
                    ..
                } => self.list_folder_children(database.as_deref(), &schema, folder),
                ParsedObjectId::Relation {
                    database,
                    kind,
                    schema,
                    name,
                    ..
                } => self.list_columns_nodes(database.as_deref(), kind, &schema, &name),
                ParsedObjectId::Column { .. }
                | ParsedObjectId::Named { .. }
                | ParsedObjectId::RelationChild { .. } => Ok(vec![]),
            },
        }
    }

    fn describe(&self, object_id: &str) -> ConnectionResult<TableSchema> {
        match parse_object_id(object_id)? {
            ParsedObjectId::Relation {
                database,
                kind,
                schema,
                name,
                ..
            } => self.describe_relation(database.as_deref(), kind, &schema, &name),
            _ => Err(ConnectionError::invalid_config(
                "describe expects table or view id",
            )),
        }
    }
}

impl PostgresObjectTree {
    /// #2109 — Flutter pg_tree parity: connections_panel_pg_tree.dart:3
    /// (`_PgDatabasesNode` root). The non-template databases on the MAIN
    /// pool; the mirror query is postgres_connection.dart's `listDatabases`.
    fn list_databases(&self) -> ConnectionResult<Vec<SqlObjectNode>> {
        self.session.with_pool(|pool| {
            let pool = pool.clone();
            runtime::block_on_handed_off(async move {
                let rows = sqlx::query(
                    "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
                )
                .fetch_all(&pool)
                .await
                .map_err(postgres_err)?;

                Ok(rows
                    .into_iter()
                    .map(|r| {
                        let name: String = r.get(0);
                        // #2109 review: database=None here — the node's NAME
                        // is the database; only nodes under it carry it.
                        SqlObjectNode::new(
                            database_id(DRIVER, &name),
                            name,
                            SqlObjectKind::Database,
                            None,
                            None,
                        )
                    })
                    .collect())
            })
        })
    }

    /// #2109 — Flutter pg_tree parity: connections_panel_pg_tree.dart:161-198
    /// (`_PgDatabaseNode`) — the Extensions and Foreign data tool rows come
    /// FIRST, then the schemas. `DbToolKind::ALL` keeps that order
    /// (Extensions, then ForeignData). #2109 review: the schemas hang
    /// inside Flutter's "Schemas (N)" group row (`_PgSchemasNode`,
    /// connections_panel_pg_tree.dart:189-198,313), not directly under the
    /// database — the count rides the group's label.
    fn list_database_children(&self, database: &str) -> ConnectionResult<Vec<SqlObjectNode>> {
        // #2706: parent/db strings shared per expansion (Arc clone per
        // node instead of a fresh String).
        let parent: Arc<str> = Arc::from(database_id(DRIVER, database));
        let db_arc: Arc<str> = Arc::from(database);
        let mut nodes: Vec<SqlObjectNode> = DbToolKind::ALL
            .into_iter()
            .map(|tool| {
                SqlObjectNode::new(
                    db_tool_id(DRIVER, tool, database),
                    tool.label().to_owned(),
                    tool.kind(),
                    None,
                    Some(Arc::clone(&parent)),
                )
                // #2109 review: the tool row's detail query runs against
                // THIS database (fetch_extensions / fetch_foreign_data).
                .with_database(Some(Arc::clone(&db_arc)))
            })
            .collect();
        // #2109 review: the count needs a CONNECT to the sibling
        // database — a denied login (or a database mid-restore) fails
        // it, and Flutter keeps the tool rows static around a failed
        // schemas section (connections_panel_pg_tree.dart:_PgDatabaseNode
        // — the error row sits between the tool rows and the schemas).
        // Degrade the label instead of failing the whole child list; the
        // group's own expansion surfaces the error with its Retry.
        if let Some(label) = schemas_group_label(self.count_schemas(database)) {
            nodes.push(
                SqlObjectNode::new(
                    schemas_folder_id(DRIVER, database),
                    label,
                    SqlObjectKind::Schemas,
                    None,
                    Some(Arc::clone(&parent)),
                )
                .with_database(Some(Arc::clone(&db_arc))),
            );
        }
        Ok(nodes)
    }

    /// #2109 review: the group label only needs the COUNT — `count(*)`
    /// with list_schemas' exact nspname filter, so no rows leave the
    /// server per database. The Schemas-folder expansion re-lists them
    /// anyway: Flutter loads schemas eagerly per database
    /// (connections_panel_pg_tree.dart `_PgDatabaseNode._loadSchemas`),
    /// while the Tauri tree fetches lazily per node — one extra catalog
    /// scan per expansion is the honest cost, and a provider-side cache
    /// would go stale across Refresh.
    fn count_schemas(&self, database: &str) -> ConnectionResult<i64> {
        let (session, db) = self.db_of(Some(database));
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            sqlx::query_scalar(
                "SELECT count(*)
                 FROM pg_namespace
                 WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
                   AND nspname NOT LIKE 'pg\\_temp%' ESCAPE '\\'
                   AND nspname NOT LIKE 'pg\\_toast\\_temp%' ESCAPE '\\'",
            )
            .fetch_one(&pool)
            .await
            .map_err(postgres_err)
        })
    }

    /// The database's schema nodes — children of its "Schemas (N)" group
    /// row (#2109), so `parent` is the group id, not the database id.
    fn list_schemas(&self, database: Option<&str>) -> ConnectionResult<Vec<SqlObjectNode>> {
        let (session, db) = self.db_of(database);
        // #2706: parent/db strings shared per expansion.
        let parent: Arc<str> = Arc::from(schemas_folder_id(DRIVER, &db));
        let db_arc: Arc<str> = Arc::from(db.as_str());
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            // #2109 review — ACKNOWLEDGED deviation: the pg_namespace filter
            // excludes session temp schemas (`pg_temp%`, `pg_toast_temp%`)
            // where Flutter's information_schema.schemata list (listSchemas)
            // includes them. Deliberate: temp schemas are session-scoped
            // noise that flickers in and out with the backends, and the
            // pooled siblings rarely hold one anyway.
            let rows = sqlx::query(
                "SELECT nspname
                 FROM pg_namespace
                 WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
                   AND nspname NOT LIKE 'pg\\_temp%' ESCAPE '\\'
                   AND nspname NOT LIKE 'pg\\_toast\\_temp%' ESCAPE '\\'
                 ORDER BY nspname",
            )
            .fetch_all(&pool)
            .await
            .map_err(postgres_err)?;

            Ok(rows
                .into_iter()
                .map(|r| {
                    let name: String = r.get(0);
                    SqlObjectNode::new(
                        schema_id(DRIVER, Some(&db), &name),
                        name,
                        SqlObjectKind::Schema,
                        None,
                        Some(Arc::clone(&parent)),
                    )
                    .with_database(Some(Arc::clone(&db_arc)))
                })
                .collect())
        })
    }

    fn list_schema_folders(
        &self,
        database: Option<&str>,
        schema: &str,
    ) -> ConnectionResult<Vec<SqlObjectNode>> {
        // #2706: parent/schema/db strings shared per expansion.
        let parent: Arc<str> = Arc::from(schema_id(DRIVER, database, schema));
        let schema_arc: Arc<str> = Arc::from(schema);
        let db_arc: Option<Arc<str>> = database.map(Arc::from);
        Ok(SchemaFolderKind::ALL
            .into_iter()
            .map(|folder| {
                SqlObjectNode::new(
                    folder_id(DRIVER, database, schema, folder),
                    folder.label().to_owned(),
                    SqlObjectKind::Folder,
                    Some(Arc::clone(&schema_arc)),
                    Some(Arc::clone(&parent)),
                )
                // #2109 review: mirror the id's own database segment —
                // the folder belongs to the database its schema id names
                // (the connected database for a legacy flat id).
                .with_database(db_arc.as_ref().map(Arc::clone))
            })
            .collect())
    }

    fn list_folder_children(
        &self,
        database: Option<&str>,
        schema: &str,
        folder: SchemaFolderKind,
    ) -> ConnectionResult<Vec<SqlObjectNode>> {
        match folder {
            SchemaFolderKind::Tables => {
                self.list_relations(database, schema, RelationFilter::Tables)
            }
            SchemaFolderKind::Views => self.list_relations(database, schema, RelationFilter::Views),
            SchemaFolderKind::MaterializedViews => {
                self.list_relations(database, schema, RelationFilter::MaterializedViews)
            }
            SchemaFolderKind::Functions => self.list_named_objects(
                database,
                schema,
                // #2109 review — postgres_connection.dart:697-710 parity:
                // Flutter lists routines through information_schema.routines
                // with `routine_type = 'FUNCTION'`, and PG 16's catalog maps
                // `CASE prokind WHEN 'f' THEN 'FUNCTION' WHEN 'p' THEN
                // 'PROCEDURE' ELSE NULL` there (verified empirically) — so
                // aggregates ('a') and CREATE WINDOW definitions ('w') get a
                // NULL routine_type and are EXCLUDED from Flutter's list.
                // `prokind = 'f'` mirrors exactly that, not a broader
                // pg_proc scan.
                "SELECT DISTINCT p.proname
                 FROM pg_proc p
                 JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE n.nspname = $1
                   AND p.prokind = 'f'
                 ORDER BY p.proname",
                SchemaFolderKind::Functions,
                SqlObjectKind::Function,
            ),
            SchemaFolderKind::Sequences => self.list_named_objects(
                database,
                schema,
                "SELECT c.relname
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1 AND c.relkind = 'S'
                 ORDER BY c.relname",
                SchemaFolderKind::Sequences,
                SqlObjectKind::Sequence,
            ),
            SchemaFolderKind::Indexes => self.list_relation_children(
                database,
                schema,
                "SELECT c.relname::text, i.relname::text
                 FROM pg_index x
                 JOIN pg_class c ON c.oid = x.indrelid
                 JOIN pg_class i ON i.oid = x.indexrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1
                   AND c.relkind IN ('r', 'm', 'p')
                 ORDER BY c.relname, i.relname",
                SchemaFolderKind::Indexes,
                SqlObjectKind::Index,
            ),
            SchemaFolderKind::Triggers => self.list_relation_children(
                database,
                schema,
                "SELECT c.relname::text, t.tgname::text
                 FROM pg_trigger t
                 JOIN pg_class c ON c.oid = t.tgrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1
                   AND NOT t.tgisinternal
                 ORDER BY c.relname, t.tgname",
                SchemaFolderKind::Triggers,
                SqlObjectKind::Trigger,
            ),
            SchemaFolderKind::Types => self.list_named_objects(
                database,
                schema,
                "SELECT t.typname::text
                 FROM pg_type t
                 JOIN pg_namespace n ON n.oid = t.typnamespace
                 WHERE n.nspname = $1
                   AND t.typtype IN ('c', 'd', 'e', 'r', 'm')
                 ORDER BY t.typname",
                SchemaFolderKind::Types,
                SqlObjectKind::Type,
            ),
        }
    }

    fn list_relations(
        &self,
        database: Option<&str>,
        schema: &str,
        filter: RelationFilter,
    ) -> ConnectionResult<Vec<SqlObjectNode>> {
        let (session, db) = self.db_of(database);
        let schema_owned: Arc<str> = Arc::from(schema);
        // #2706: the db string is shared per expansion (Arc clone per
        // node instead of a fresh String).
        let db_arc: Arc<str> = Arc::from(db.as_str());
        let sql = match filter {
            RelationFilter::Tables => {
                "SELECT c.relname, c.relkind::text
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1
                   AND c.relkind IN ('r', 'p')
                   AND NOT c.relispartition
                 ORDER BY c.relname"
            }
            RelationFilter::Views => {
                "SELECT c.relname, c.relkind::text
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1
                   AND c.relkind = 'v'
                 ORDER BY c.relname"
            }
            RelationFilter::MaterializedViews => {
                "SELECT c.relname, c.relkind::text
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1
                   AND c.relkind = 'm'
                 ORDER BY c.relname"
            }
        };
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            let rows = sqlx::query(sql)
                .bind(&*schema_owned)
                .fetch_all(&pool)
                .await
                .map_err(postgres_err)?;

            let parent: Arc<str> =
                Arc::from(folder_id(DRIVER, Some(&db), &schema_owned, filter.folder()));
            Ok(rows
                .into_iter()
                .map(|r| {
                    let name: String = r.get(0);
                    let relkind: String = r.get(1);
                    let kind = match relkind.as_str() {
                        "v" => SqlObjectKind::View,
                        "m" => SqlObjectKind::MaterializedView,
                        _ => SqlObjectKind::Table,
                    };
                    SqlObjectNode::new(
                        relation_id(DRIVER, Some(&db), kind, &schema_owned, &name),
                        name,
                        kind,
                        Some(Arc::clone(&schema_owned)),
                        Some(Arc::clone(&parent)),
                    )
                    .with_database(Some(Arc::clone(&db_arc)))
                })
                .collect())
        })
    }

    fn list_named_objects(
        &self,
        database: Option<&str>,
        schema: &str,
        sql: &str,
        folder: SchemaFolderKind,
        kind: SqlObjectKind,
    ) -> ConnectionResult<Vec<SqlObjectNode>> {
        let (session, db) = self.db_of(database);
        let schema_owned: Arc<str> = Arc::from(schema);
        // #2706: the db string is shared per expansion (Arc clone per
        // node instead of a fresh String).
        let db_arc: Arc<str> = Arc::from(db.as_str());
        // #2267: the hand-off future must be Send + 'static — the SQL text
        // is owned for the read, not borrowed from the parameter.
        let sql = sql.to_owned();
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
                .bind(&*schema_owned)
                .fetch_all(&pool)
                .await
                .map_err(postgres_err)?;

            let parent: Arc<str> = Arc::from(folder_id(DRIVER, Some(&db), &schema_owned, folder));
            Ok(rows
                .into_iter()
                .map(|r| {
                    let name: String = r.get(0);
                    SqlObjectNode::new(
                        named_object_id(DRIVER, Some(&db), kind, &schema_owned, &name),
                        name,
                        kind,
                        Some(Arc::clone(&schema_owned)),
                        Some(Arc::clone(&parent)),
                    )
                    .with_database(Some(Arc::clone(&db_arc)))
                })
                .collect())
        })
    }

    fn list_relation_children(
        &self,
        database: Option<&str>,
        schema: &str,
        sql: &str,
        folder: SchemaFolderKind,
        kind: SqlObjectKind,
    ) -> ConnectionResult<Vec<SqlObjectNode>> {
        let (session, db) = self.db_of(database);
        let schema_owned: Arc<str> = Arc::from(schema);
        // #2706: the db string is shared per expansion (Arc clone per
        // node instead of a fresh String).
        let db_arc: Arc<str> = Arc::from(db.as_str());
        // #2267: the hand-off future must be Send + 'static — the SQL text
        // is owned for the read, not borrowed from the parameter.
        let sql = sql.to_owned();
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
                .bind(&*schema_owned)
                .fetch_all(&pool)
                .await
                .map_err(postgres_err)?;

            let parent: Arc<str> = Arc::from(folder_id(DRIVER, Some(&db), &schema_owned, folder));
            Ok(rows
                .into_iter()
                .map(|r| {
                    let table: String = r.get(0);
                    let name: String = r.get(1);
                    let label = format!("{table}.{name}");
                    SqlObjectNode::new(
                        relation_child_id(DRIVER, Some(&db), kind, &schema_owned, &table, &name),
                        label,
                        kind,
                        Some(Arc::clone(&schema_owned)),
                        Some(Arc::clone(&parent)),
                    )
                    .with_database(Some(Arc::clone(&db_arc)))
                })
                .collect())
        })
    }

    fn list_columns_nodes(
        &self,
        database: Option<&str>,
        kind: SqlObjectKind,
        schema: &str,
        table: &str,
    ) -> ConnectionResult<Vec<SqlObjectNode>> {
        // #2282 R9: the tree only shows column names — the full
        // describe_relation (per-column PK correlated subquery +
        // pg_get_expr defaults + format_type) stays for the detail view.
        let (session, db) = self.db_of(database);
        let schema_owned: Arc<str> = Arc::from(schema);
        let table_owned = table.to_owned();
        // #2706: the db string is shared per expansion (Arc clone per
        // node instead of a fresh String).
        let db_arc: Arc<str> = Arc::from(db.as_str());
        // #2282 review: constrain the relation kind — the listing folders
        // query the same relkinds, so an expansion can only see the
        // relation the node was built from.
        let kinds = relation_kinds(kind);
        // #2706: the parent id string is shared per expansion.
        let parent: Arc<str> = Arc::from(relation_id(DRIVER, Some(&db), kind, schema, table));
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            let rows = sqlx::query(
                "SELECT a.attname
                 FROM pg_attribute a
                 JOIN pg_class c ON c.oid = a.attrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1
                   AND c.relname = $2
                   AND c.relkind::text = ANY($3)
                   AND a.attnum > 0
                   AND NOT a.attisdropped
                 ORDER BY a.attnum",
            )
            .bind(&*schema_owned)
            .bind(&table_owned)
            .bind(&kinds)
            .fetch_all(&pool)
            .await
            .map_err(postgres_err)?;
            Ok(rows
                .iter()
                .map(|r| {
                    let name: String = r.get(0);
                    SqlObjectNode::new(
                        column_id(DRIVER, Some(&db), kind, &schema_owned, &table_owned, &name),
                        name,
                        SqlObjectKind::Column,
                        Some(Arc::clone(&schema_owned)),
                        Some(Arc::clone(&parent)),
                    )
                    .with_database(Some(Arc::clone(&db_arc)))
                })
                .collect())
        })
    }

    fn describe_relation(
        &self,
        database: Option<&str>,
        kind: SqlObjectKind,
        schema: &str,
        table: &str,
    ) -> ConnectionResult<TableSchema> {
        let (session, db) = self.db_of(database);
        let schema = schema.to_owned();
        let table = table.to_owned();
        // #2282 review: same relkind constraint as the light query — a
        // same-named table/view pair must not merge into one detail.
        let kinds = relation_kinds(kind);
        runtime::block_on_handed_off(async move {
            let pool = session.pool_for(&db).await?;
            let rows = sqlx::query(
                "SELECT a.attname,
                        pg_catalog.format_type(a.atttypid, a.atttypmod),
                        NOT a.attnotnull,
                        COALESCE(
                          (SELECT a2.attnum
                           FROM pg_index i
                           JOIN pg_attribute a2
                             ON a2.attrelid = i.indrelid AND a2.attnum = ANY (i.indkey)
                           WHERE i.indrelid = c.oid AND i.indisprimary AND a2.attname = a.attname
                           LIMIT 1),
                          0
                        ) AS pk_pos,
                        pg_get_expr(ad.adbin, ad.adrelid)
                 FROM pg_attribute a
                 JOIN pg_class c ON c.oid = a.attrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 LEFT JOIN pg_attrdef ad
                   ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
                 WHERE n.nspname = $1
                   AND c.relname = $2
                   AND c.relkind::text = ANY($3)
                   AND a.attnum > 0
                   AND NOT a.attisdropped
                 ORDER BY a.attnum",
            )
            .bind(&schema)
            .bind(&table)
            .bind(&kinds)
            .fetch_all(&pool)
            .await
            .map_err(postgres_err)?;

            if rows.is_empty() {
                return Err(postgres_err(format!("relation {schema}.{table} not found")));
            }

            let mut columns = Vec::with_capacity(rows.len());
            let mut primary_keys = Vec::new();
            for r in rows {
                let name: String = r.get(0);
                let data_type: String = r.get(1);
                let is_nullable: bool = r.get(2);
                let pk_pos: i32 = r.get(3);
                let default_value: Option<String> = r.get(4);
                let is_primary_key = pk_pos > 0;
                if is_primary_key {
                    primary_keys.push(name.clone());
                }
                columns.push(ColumnMeta {
                    name,
                    data_type,
                    is_nullable,
                    is_primary_key,
                    primary_key_position: if is_primary_key { Some(pk_pos) } else { None },
                    default_value,
                });
            }

            Ok(TableSchema {
                table_name: table,
                schema: Some(schema),
                columns,
                primary_keys,
            })
        })
    }
}

enum RelationFilter {
    Tables,
    Views,
    MaterializedViews,
}

impl RelationFilter {
    fn folder(self) -> SchemaFolderKind {
        match self {
            Self::Tables => SchemaFolderKind::Tables,
            Self::Views => SchemaFolderKind::Views,
            Self::MaterializedViews => SchemaFolderKind::MaterializedViews,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::manager::ConnectionSession;
    use crate::connection::postgres::{open_postgres, PostgresConnectParams};
    use crate::connection::postgres_object_detail::{fetch_detail, PostgresObjectDetail};

    /// #2109 review: mirrors the MySQL live tests' env handling —
    /// QUERYA_PG_HOST/PORT/DB/USER/PASSWORD override the local-container
    /// defaults, and every skip (QUERYA_SKIP_PG, failed connect) ECHOes
    /// its reason instead of vanishing through a bare `.ok()`.
    fn live_session() -> Option<PostgresSession> {
        if std::env::var_os("QUERYA_SKIP_PG").is_some() {
            eprintln!("skip postgres live test (QUERYA_SKIP_PG)");
            return None;
        }
        let host = std::env::var("QUERYA_PG_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port: u16 = std::env::var("QUERYA_PG_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(5432);
        let database = std::env::var("QUERYA_PG_DB").unwrap_or_else(|_| "querya".into());
        let user = std::env::var("QUERYA_PG_USER").unwrap_or_else(|_| "querya".into());
        let password = std::env::var("QUERYA_PG_PASSWORD").unwrap_or_else(|_| "querya".into());
        match open_postgres(PostgresConnectParams {
            host,
            port,
            database,
            user,
            password: Some(password),
            id: None,
            ssl_mode: None,
        }) {
            Ok(s) => Some(s),
            Err(e) => {
                eprintln!("skip postgres live test: {e}");
                None
            }
        }
    }

    /// #2109 review: the three arms of the "Schemas (N)" group label —
    /// empty skips the row (Flutter gates on a NON-EMPTY list,
    /// connections_panel_pg_tree.dart:189), a count rides the label, and a
    /// failed count degrades to the count-less label.
    #[test]
    fn schemas_group_label_gates_like_flutter() {
        assert_eq!(schemas_group_label(Ok(0)), None);
        assert_eq!(schemas_group_label(Ok(3)).as_deref(), Some("Schemas (3)"));
        assert_eq!(
            schemas_group_label(Err(ConnectionError::io("connect denied"))).as_deref(),
            Some("Schemas")
        );
    }

    /// #2109: the walk starts at the database level (querya + analytics on
    /// the CI container), each database's children open with the Extensions
    /// and Foreign data tool rows, and the shop.customers / functions /
    /// indexes assertions keep working through the new depth.
    ///
    /// #2109 review: the SEED-dependent assertions are gated — a legitimate
    /// server without the CI seed (no `analytics` database, no shop schema)
    /// degrades to the basic root/database/tool-row/schema-group assertions
    /// with an eprintln'd skip reason instead of going RED, like the MySQL
    /// live tests.
    #[test]
    fn live_postgres_tree_databases_and_shop_schema() {
        let Some(session) = live_session() else {
            return;
        };
        let tree = PostgresObjectTree::new(session.clone_handle());
        let connected_db = session.database().to_owned();

        let databases = tree.list_children(None).expect("databases");
        assert!(!databases.is_empty(), "no databases listed");
        let Some(querya) = databases.iter().find(|d| d.name == connected_db) else {
            eprintln!(
                "skip PG tree walk: connected database {connected_db:?} missing from {:?}",
                databases.iter().map(|d| &d.name).collect::<Vec<_>>()
            );
            session.disconnect().ok();
            return;
        };
        assert_eq!(querya.kind, SqlObjectKind::Database);
        assert!(querya.expandable);

        // Tool rows FIRST (Flutter order), then the "Schemas (N)" group
        // row that nests the database's schemas (#2109 review —
        // connections_panel_pg_tree.dart:313 _PgSchemasNode parity).
        let children = tree.list_children(Some(&querya.id)).expect("db children");
        assert_eq!(
            children.first().map(|c| c.name.as_str()),
            Some("Extensions")
        );
        assert_eq!(
            children.first().map(|c| c.kind),
            Some(SqlObjectKind::Extension)
        );
        assert_eq!(
            children.get(1).map(|c| c.name.as_str()),
            Some("Foreign data")
        );
        assert_eq!(
            children.get(1).map(|c| c.kind),
            Some(SqlObjectKind::ForeignData)
        );
        let schemas_group = children
            .iter()
            .find(|c| c.kind == SqlObjectKind::Schemas)
            .expect("Schemas (N) group row");
        assert!(schemas_group.expandable);
        let schemas = tree
            .list_children(Some(&schemas_group.id))
            .expect("schemas");
        assert_eq!(
            schemas_group.name,
            format!("Schemas ({})", schemas.len()),
            "group label count drifts from the schema list"
        );
        assert!(
            schemas
                .iter()
                .any(|c| c.name == "public" && c.kind == SqlObjectKind::Schema),
            "public schema missing under {connected_db}"
        );

        // #2109 review seed gate: the CI seed (docker/postgres/init) gives
        // the connected database a shop schema — everything below the
        // root/database/tool-row/schema-group asserts rides on it.
        let Some(shop) = schemas
            .iter()
            .find(|c| c.name == "shop" && c.kind == SqlObjectKind::Schema)
        else {
            eprintln!(
                "PG seed missing, skipping walk assertions (no shop schema under {connected_db:?})"
            );
            session.disconnect().ok();
            return;
        };

        // The sibling database reads through its own pool — the CI seed
        // gives analytics a metrics schema. #2109 review: gated on the
        // seed's analytics database; a single-database server skips the
        // analytics walk instead of failing.
        if let Some(analytics) = databases.iter().find(|d| d.name == "analytics") {
            let analytics_children = tree
                .list_children(Some(&analytics.id))
                .expect("analytics children");
            let analytics_schemas_group = analytics_children
                .iter()
                .find(|c| c.kind == SqlObjectKind::Schemas)
                .expect("analytics Schemas group");
            let analytics_schemas = tree
                .list_children(Some(&analytics_schemas_group.id))
                .expect("analytics schemas");
            // #2109 bonus: walk INTO the sibling database and describe one
            // of its relations — list_relations + describe both route
            // through pool_for, so this proves the sibling-pool path
            // end-to-end (the CI seed's 02_analytics.sql gives analytics a
            // metrics.daily_sales).
            if let Some(metrics) = analytics_schemas
                .iter()
                .find(|c| c.name == "metrics" && c.kind == SqlObjectKind::Schema)
            {
                let metrics_folders = tree
                    .list_children(Some(&metrics.id))
                    .expect("metrics folders");
                let metrics_tables_folder = metrics_folders
                    .iter()
                    .find(|f| f.name == "Tables")
                    .expect("metrics Tables folder");
                let metrics_tables = tree
                    .list_children(Some(&metrics_tables_folder.id))
                    .expect("metrics tables");
                let daily_sales = metrics_tables
                    .iter()
                    .find(|t| t.name == "daily_sales")
                    .expect("daily_sales table");
                let metrics_desc = tree
                    .describe(&daily_sales.id)
                    .expect("describe daily_sales");
                assert!(
                    metrics_desc.primary_keys.iter().any(|k| k == "day"),
                    "daily_sales PK missing: {:?}",
                    metrics_desc.primary_keys
                );
            } else {
                eprintln!(
                    "PG seed missing, skipping the metrics walk (no metrics schema under analytics)"
                );
            }
        } else {
            eprintln!("PG seed missing, skipping the analytics walk (no analytics database)");
        }

        // The tool-row details resolve (#2109): plpgsql exists in every
        // database; the CI seed creates no FDWs, so an empty list is fine.
        let ext_detail = fetch_detail(&session, &children[0].id).expect("extension detail");
        match ext_detail {
            PostgresObjectDetail::Extensions { database, rows, .. } => {
                assert_eq!(database, connected_db);
                assert!(
                    rows.iter().any(|r| r.name == "plpgsql"),
                    "plpgsql missing from {:?}",
                    rows.iter().map(|r| &r.name).collect::<Vec<_>>()
                );
            }
            other => panic!("expected Extensions, got {other:?}"),
        }
        let fdw_detail = fetch_detail(&session, &children[1].id).expect("fdw detail");
        match fdw_detail {
            PostgresObjectDetail::ForeignData { .. } => {}
            other => panic!("expected ForeignData, got {other:?}"),
        }

        let folders = tree.list_children(Some(&shop.id)).expect("folders");
        let names: Vec<_> = folders.iter().map(|f| f.name.as_str()).collect();
        assert!(names.contains(&"Tables"));
        assert!(names.contains(&"Functions"));
        assert!(names.contains(&"Indexes"));
        assert!(names.contains(&"Triggers"));
        assert!(folders.iter().all(|f| f.kind == SqlObjectKind::Folder));

        let tables_folder = folders.iter().find(|f| f.name == "Tables").unwrap();
        let tables = tree.list_children(Some(&tables_folder.id)).expect("tables");
        assert!(tables.iter().any(|r| r.name == "customers"));

        // #2731: the partitioned parent IS a relation, its child is not —
        // the Tables folder already excludes children; the fixture gates
        // itself (a pre-fixture volume simply has no events).
        if tables.iter().any(|r| r.name == "events") {
            assert!(
                !tables.iter().any(|r| r.name == "events_2024"),
                "the partition child must not ride the Tables folder"
            );
        }

        let customers = tables.iter().find(|r| r.name == "customers").unwrap();
        let cols = tree.list_children(Some(&customers.id)).expect("cols");
        assert!(cols.iter().any(|c| c.name == "id"));
        let desc = tree.describe(&customers.id).expect("describe");
        assert!(desc.primary_keys.iter().any(|k| k == "id"));

        let fn_folder = folders.iter().find(|f| f.name == "Functions").unwrap();
        let functions = tree.list_children(Some(&fn_folder.id)).expect("functions");
        assert!(
            !functions.is_empty(),
            "shop schema should expose functions in the tree"
        );
        assert!(functions.iter().all(|f| f.kind == SqlObjectKind::Function));

        let idx_folder = folders.iter().find(|f| f.name == "Indexes").unwrap();
        let indexes = tree.list_children(Some(&idx_folder.id)).expect("indexes");
        assert!(indexes.iter().any(|i| i.name.contains("customers")));
        assert!(indexes.iter().all(|i| i.kind == SqlObjectKind::Index));

        // #2100: the switcher's count batch spans the same tree — the
        // seeded shop.customers row carries its database segment and a
        // table kind (reltuples is an estimate, None until analyzed).
        let counts = crate::connection::row_counts::postgres_counts(&session).expect("counts");
        let customers_count = counts
            .iter()
            .find(|c| c.name == "customers" && c.schema == "shop")
            .expect("shop.customers in the count batch");
        assert_eq!(
            customers_count.database.as_deref(),
            Some(connected_db.as_str())
        );
        assert_eq!(customers_count.kind, SqlObjectKind::Table);

        // #2731: the count batch reads the SAME relation set as the tree —
        // the parent carries a count row, the child never does.
        if counts.iter().any(|c| c.name == "events" && c.schema == "shop") {
            let events = counts
                .iter()
                .find(|c| c.name == "events" && c.schema == "shop")
                .expect("the parent row is in the batch");
            assert_eq!(events.kind, SqlObjectKind::Table);
            assert!(
                counts.iter().all(|c| c.name != "events_2024"),
                "the partition child must not ride the count batch"
            );
        }

        session.disconnect().ok();
    }
}
