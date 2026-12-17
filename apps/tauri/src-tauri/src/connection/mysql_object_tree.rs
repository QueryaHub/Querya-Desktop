//! MySQL [`ObjectTreeProvider`] — databases → tables/views → columns.

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::introspect::{ColumnMeta, TableSchema};
use super::mysql::{decode_opt_text, decode_text, MysqlSession};
use super::object_tree::{
    column_id, named_object_id, parse_object_id, relation_id, schema_id, ObjectTreeProvider,
    ParsedObjectId, SqlObjectKind, SqlObjectNode,
};
use super::runtime;
use std::sync::Arc;

const DRIVER: DriverKind = DriverKind::Mysql;

pub struct MysqlObjectTree {
    session: MysqlSession,
}

/// information_schema TABLE_TYPE values a tree relation kind expands to
/// (#2282 review: a table and a view can share one schema+name — the
/// node's kind picks the right relation instead of merging both column
/// lists).
fn table_types(kind: SqlObjectKind) -> Vec<String> {
    match kind {
        SqlObjectKind::Table => vec!["BASE TABLE".to_string()],
        SqlObjectKind::View => vec!["VIEW".to_string(), "SYSTEM VIEW".to_string()],
        SqlObjectKind::MaterializedView => vec!["MATERIALIZED VIEW".to_string()],
        _ => vec![
            "BASE TABLE".to_string(),
            "VIEW".to_string(),
            "SYSTEM VIEW".to_string(),
            "MATERIALIZED VIEW".to_string(),
        ],
    }
}

impl MysqlObjectTree {
    pub fn new(session: MysqlSession) -> Self {
        Self { session }
    }
}

impl ObjectTreeProvider for MysqlObjectTree {
    fn list_children(&self, parent_id: Option<&str>) -> ConnectionResult<Vec<SqlObjectNode>> {
        match parent_id {
            None => self.list_schemas(),
            Some(id) => match parse_object_id(id)? {
                ParsedObjectId::Schema { schema, .. } => self.list_relations(&schema, id),
                ParsedObjectId::Relation {
                    kind, schema, name, ..
                } => self.list_columns(kind, &schema, &name, id),
                ParsedObjectId::Column { .. }
                | ParsedObjectId::Folder { .. }
                | ParsedObjectId::Named { .. }
                | ParsedObjectId::RelationChild { .. }
                | ParsedObjectId::Database { .. }
                | ParsedObjectId::DbTool { .. }
                | ParsedObjectId::SchemasFolder { .. } => Ok(vec![]),
            },
        }
    }

    fn describe(&self, object_id: &str) -> ConnectionResult<TableSchema> {
        match parse_object_id(object_id)? {
            ParsedObjectId::Relation {
                kind, schema, name, ..
            } => self.describe_relation(kind, &schema, &name),
            _ => Err(ConnectionError::invalid_config(
                "describe requires a table or view id",
            )),
        }
    }
}

impl MysqlObjectTree {
    fn list_schemas(&self) -> ConnectionResult<Vec<SqlObjectNode>> {
        self.session.with_pool(|pool| {
            let pool = pool.clone();
            runtime::block_on_handed_off(async move {
                let rows = sqlx::query(
                    "SELECT SCHEMA_NAME
                     FROM information_schema.SCHEMATA
                     WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
                     ORDER BY SCHEMA_NAME",
                )
                .fetch_all(&pool)
                .await
                .map_err(mysql_err)?;

                rows.into_iter()
                    .map(|r| {
                        let name = text(&r, 0)?;
                        // #2706: the schema string is shared per row (Arc).
                        let name_arc: Arc<str> = Arc::from(name.as_str());
                        Ok(SqlObjectNode::new(
                            schema_id(DRIVER, None, &name_arc),
                            name,
                            SqlObjectKind::Schema,
                            Some(name_arc),
                            None,
                        ))
                    })
                    .collect::<ConnectionResult<Vec<_>>>()
            })
        })
    }

    fn list_relations(
        &self,
        schema: &str,
        parent_id: &str,
    ) -> ConnectionResult<Vec<SqlObjectNode>> {
        // #2706: the schema/parent strings are shared per expansion
        // (Arc clone per node instead of a fresh String).
        let schema: Arc<str> = Arc::from(schema);
        let parent_id: Arc<str> = Arc::from(parent_id);
        self.session.with_pool(|pool| {
            let pool = pool.clone();
            runtime::block_on_handed_off(async move {
                let rows = sqlx::query(
                    "SELECT TABLE_NAME, TABLE_TYPE
                     FROM information_schema.TABLES
                     WHERE TABLE_SCHEMA = ?
                     ORDER BY TABLE_TYPE, TABLE_NAME",
                )
                .bind(&*schema)
                .fetch_all(&pool)
                .await
                .map_err(mysql_err)?;

                // Decode first, filter second: the decode can fail (#2268)
                // and `filter_map` has no error channel.
                let decoded: Vec<(String, String)> = rows
                    .into_iter()
                    .map(|r| Ok((text(&r, 0)?, text(&r, 1)?)))
                    .collect::<ConnectionResult<_>>()?;

                let relations: Vec<SqlObjectNode> = decoded
                    .into_iter()
                    .filter_map(|(name, table_type)| {
                        let kind = match table_type.as_str() {
                            "VIEW" | "SYSTEM VIEW" => SqlObjectKind::View,
                            "BASE TABLE" => SqlObjectKind::Table,
                            _ => return None,
                        };
                        Some(SqlObjectNode::new(
                            relation_id(DRIVER, None, kind, &schema, &name),
                            name,
                            kind,
                            Some(schema.clone()),
                            Some(parent_id.clone()),
                        ))
                    })
                    .collect();

                // #2109: routines join the same child list — Flutter's
                // _MysqlDatabaseNode renders Procedures and Functions
                // groups (connections_panel_mysql.dart:546-566); the
                // Tauri MySQL tree is flat chrome, so they land after the
                // tables. #2109 review: the CASE keeps Flutter's group
                // order — 'FUNCTION' < 'PROCEDURE' alphabetically, which
                // is the inverse of the Flutter tree. Both columns decode
                // like the rest (#2268).
                let routine_rows = sqlx::query(
                    "SELECT ROUTINE_NAME, ROUTINE_TYPE
                     FROM information_schema.ROUTINES
                     WHERE ROUTINE_SCHEMA = ?
                     ORDER BY CASE ROUTINE_TYPE
                                WHEN 'PROCEDURE' THEN 0 ELSE 1 END,
                              ROUTINE_NAME",
                )
                .bind(&*schema)
                .fetch_all(&pool)
                .await
                .map_err(mysql_err)?;
                let routines: Vec<(String, String)> = routine_rows
                    .into_iter()
                    .map(|r| Ok((text(&r, 0)?, text(&r, 1)?)))
                    .collect::<ConnectionResult<_>>()?;

                let mut all = relations;
                all.extend(routines.into_iter().filter_map(|(name, routine_type)| {
                    let kind = match routine_type.as_str() {
                        "PROCEDURE" => SqlObjectKind::Procedure,
                        "FUNCTION" => SqlObjectKind::Function,
                        _ => return None,
                    };
                    Some(SqlObjectNode::new(
                        named_object_id(DRIVER, None, kind, &schema, &name),
                        name,
                        kind,
                        Some(schema.clone()),
                        Some(parent_id.clone()),
                    ))
                }));
                Ok(all)
            })
        })
    }

    fn list_columns(
        &self,
        kind: SqlObjectKind,
        schema: &str,
        table: &str,
        parent_id: &str,
    ) -> ConnectionResult<Vec<SqlObjectNode>> {
        // #2282 R9: the tree only shows column names — the six-column
        // information_schema.COLUMNS read (COLUMN_TYPE + defaults + key)
        // stays for the detail view. #2282 review: the TABLE_TYPE filter
        // keeps a same-named table/view pair from merging.
        //
        // #2268 review: COLUMNS has no TABLE_TYPE column — the filter
        // referenced a column that does not exist, and the query never ran
        // against a live MySQL (the tree aborted on the VARBINARY decode
        // before reaching it). Join TABLES so the #2282 separation is real.
        // #2706: the schema/parent strings are shared per expansion.
        let schema_owned: Arc<str> = Arc::from(schema);
        let table_owned = table.to_owned();
        let parent_owned: Arc<str> = Arc::from(parent_id);
        // #2706: the hand-off future owns `schema_owned`; the node loop
        // below clones the Arc instead of re-allocating the String.
        let schema_arc = Arc::clone(&schema_owned);
        let types = table_types(kind).join(",");
        let names = self.session.with_pool(|pool| {
            let pool = pool.clone();
            runtime::block_on_handed_off(async move {
                let rows = sqlx::query(
                    "SELECT C.COLUMN_NAME
                     FROM information_schema.COLUMNS C
                     JOIN information_schema.TABLES T
                       ON T.TABLE_SCHEMA = C.TABLE_SCHEMA
                      AND T.TABLE_NAME = C.TABLE_NAME
                     WHERE C.TABLE_SCHEMA = ? AND C.TABLE_NAME = ?
                       AND FIND_IN_SET(T.TABLE_TYPE, ?)
                     ORDER BY C.ORDINAL_POSITION",
                )
                .bind(&*schema_owned)
                .bind(&table_owned)
                .bind(&types)
                .fetch_all(&pool)
                .await
                .map_err(mysql_err)?;
                let names: Vec<String> = rows
                    .iter()
                    .map(|r| text(r, 0))
                    .collect::<ConnectionResult<_>>()?;
                Ok(names)
            })
        })?;
        Ok(names
            .into_iter()
            .map(|name| {
                SqlObjectNode::new(
                    column_id(DRIVER, None, kind, schema, table, &name),
                    name,
                    SqlObjectKind::Column,
                    Some(Arc::clone(&schema_arc)),
                    Some(Arc::clone(&parent_owned)),
                )
            })
            .collect())
    }

    fn describe_relation(
        &self,
        kind: SqlObjectKind,
        schema: &str,
        table: &str,
    ) -> ConnectionResult<TableSchema> {
        let schema = schema.to_owned();
        let table = table.to_owned();
        // #2282 review: same TABLE_TYPE constraint as the light query.
        let types = table_types(kind).join(",");
        self.session.with_pool(|pool| {
            let pool = pool.clone();
            runtime::block_on_handed_off(async move {
                // #2268 review: the COLUMNS↔TABLES join makes #2282's
                // TABLE_TYPE filter real here too (COLUMNS has no such
                // column — see list_columns).
                let rows = sqlx::query(
                    "SELECT C.COLUMN_NAME,
                            C.COLUMN_TYPE,
                            C.IS_NULLABLE,
                            C.COLUMN_KEY,
                            C.COLUMN_DEFAULT,
                            C.ORDINAL_POSITION
                     FROM information_schema.COLUMNS C
                     JOIN information_schema.TABLES T
                       ON T.TABLE_SCHEMA = C.TABLE_SCHEMA
                      AND T.TABLE_NAME = C.TABLE_NAME
                     WHERE C.TABLE_SCHEMA = ? AND C.TABLE_NAME = ?
                       AND FIND_IN_SET(T.TABLE_TYPE, ?)
                     ORDER BY C.ORDINAL_POSITION",
                )
                .bind(&schema)
                .bind(&table)
                .bind(&types)
                .fetch_all(&pool)
                .await
                .map_err(mysql_err)?;

                if rows.is_empty() {
                    return Err(mysql_err(format!("relation {schema}.{table} not found")));
                }

                let mut columns = Vec::with_capacity(rows.len());
                let mut primary_keys = Vec::new();
                let mut pk_pos = 0i32;
                for r in rows {
                    let name = text(&r, 0)?;
                    let data_type = text(&r, 1)?;
                    let nullable = text(&r, 2)?;
                    let key = text(&r, 3)?;
                    let default_value = opt_text(&r, 4)?;
                    let is_primary_key = key == "PRI";
                    if is_primary_key {
                        pk_pos += 1;
                        primary_keys.push(name.clone());
                    }
                    columns.push(ColumnMeta {
                        name,
                        data_type,
                        is_nullable: nullable.eq_ignore_ascii_case("YES"),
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
        })
    }
}

fn mysql_err(e: impl ToString) -> ConnectionError {
    ConnectionError::driver(DriverKind::Mysql, e.to_string())
}

/// [`decode_text`](super::mysql::decode_text) mapped into the tree's error
/// taxonomy — a genuine decode failure reaches the caller as a driver error
/// (the tree renders an error row) instead of a panic (#2268).
fn text(row: &sqlx::mysql::MySqlRow, index: usize) -> ConnectionResult<String> {
    decode_text(row, index).map_err(mysql_err)
}

/// [`decode_text`](super::mysql::decode_text) for a nullable column
/// (COLUMN_DEFAULT): SQL NULL stays `None`.
fn opt_text(row: &sqlx::mysql::MySqlRow, index: usize) -> ConnectionResult<Option<String>> {
    decode_opt_text(row, index).map_err(mysql_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::mysql::{open_mysql, MysqlConnectParams};

    /// MySQL 8 reports information_schema strings as VARBINARY (#2268):
    /// every `Row::get::<String>` in the tree used to panic, and the
    /// release profile's panic=abort took the whole app down. Gated on a
    /// live MySQL like the other live tests.
    fn live_params() -> Option<MysqlConnectParams> {
        if std::env::var_os("QUERYA_SKIP_MYSQL").is_some() {
            return None;
        }
        let host = std::env::var("QUERYA_MYSQL_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port: u16 = std::env::var("QUERYA_MYSQL_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(3306);
        let database = std::env::var("QUERYA_MYSQL_DB").unwrap_or_else(|_| "querya".into());
        let user = std::env::var("QUERYA_MYSQL_USER").unwrap_or_else(|_| "querya".into());
        let password = std::env::var("QUERYA_MYSQL_PASSWORD").unwrap_or_else(|_| "querya".into());
        Some(MysqlConnectParams {
            host,
            port,
            database,
            user,
            password: Some(password),
            id: None,
            ssl_mode: None,
        })
    }

    /// #2109 review: flips `log_bin_trust_function_creators` on a root
    /// session so CREATE FUNCTION succeeds for the non-SUPER test user
    /// (error 1419 otherwise — the CI mysql:8.0 and the local
    /// querya-mysql both run `log_bin_trust_function_creators = 0`).
    /// The function must be TEST-USER-owned for the detail assertion:
    /// a root-owned function shows `Create Function: NULL` to the other
    /// user (verified on mysql:8.0 and 8.4), which is what the old
    /// root-fallback seeding hit. Tries root with the test password,
    /// then "root" (the CI container's `MYSQL_ROOT_PASSWORD`); `false`
    /// when no root could connect — CREATE FUNCTION then hits 1419 and
    /// the function assertions degrade to a skip like a server-less one.
    fn enable_function_creators(base: &MysqlConnectParams) -> bool {
        if base.user == "root" {
            // The main session IS root — its SUPER stands.
            return true;
        }
        let mut passwords = vec![base.password.clone().unwrap_or_default()];
        if passwords[0] != "root" {
            passwords.push("root".to_string());
        }
        passwords.iter().any(|password| {
            let Ok(session) = open_mysql(MysqlConnectParams {
                host: base.host.clone(),
                port: base.port,
                database: base.database.clone(),
                user: "root".to_string(),
                password: Some(password.clone()),
                id: None,
                ssl_mode: None,
            }) else {
                return false;
            };
            session
                .with_pool(|pool| {
                    runtime::block_on(async {
                        sqlx::query("SET GLOBAL log_bin_trust_function_creators = 1")
                            .execute(pool)
                            .await?;
                        // #2109 review: clear a stale probe of ANY owner
                        // first — a root-owned leftover from a run that
                        // died mid-walk hides its DDL from the test user
                        // (`Create Function: NULL`), and the seed's
                        // CREATE FUNCTION IF NOT EXISTS would keep it.
                        // (The test user cannot drop what it never owned
                        // — error 1227.)
                        sqlx::raw_sql("DROP FUNCTION IF EXISTS create_tree_probe_fn")
                            .execute(pool)
                            .await?;
                        Ok::<(), sqlx::Error>(())
                    })
                    .map_err(mysql_err)
                })
                .is_ok()
        })
    }

    /// Seeds a probe table AND a procedure/function so all four decode
    /// paths run against real information_schema rows, then walks
    /// schemas → relations → columns → describe and the routine detail.
    /// Every step used to be a panic site; the routines are #2109.
    /// #2109 review: both routines are deliberately named `create_*` —
    /// column 0 of SHOW CREATE is the routine's own name, and a
    /// CREATE-prefix scan from column 0 used to surface the name instead
    /// of the DDL for any `create_…` routine (mysql_object_detail.rs).
    #[test]
    fn live_mysql_tree_survives_varbinary_metadata() {
        let Some(params) = live_params() else {
            eprintln!("skip mysql tree live test (QUERYA_SKIP_MYSQL)");
            return;
        };
        // #2109 review: the test user's CREATE FUNCTION needs
        // log_bin_trust_function_creators (error 1419 on a binlogged
        // server without it) — flip it through a root session first so
        // the probe function is TEST-USER-owned; a root-owned function
        // hides its DDL from the test user (`Create Function: NULL`),
        // which is what the detail assertion needs. When no root could
        // connect, the seed below degrades the function assertions.
        enable_function_creators(&params);
        let session = match open_mysql(params) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip mysql tree live test: {e}");
                return;
            }
        };
        let tree = MysqlObjectTree::new(session.clone_handle());

        // #2109 review: drop a leftover probe first — a run that died
        // mid-walk (or an older seed owned by root, whose `Create
        // Function: NULL` hides the DDL from the test user) would
        // otherwise make `CREATE FUNCTION IF NOT EXISTS` keep the stale
        // ownership.
        session
            .with_pool(|pool| {
                runtime::block_on(async {
                    sqlx::raw_sql("DROP FUNCTION IF EXISTS create_tree_probe_fn")
                        .execute(pool)
                        .await?;
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(mysql_err)
            })
            .expect("drop stale probe function");

        let mut function_seeded = true;
        session
            .with_pool(|pool| {
                runtime::block_on(async {
                    sqlx::query(
                        "CREATE TABLE IF NOT EXISTS querya_tree_probe (
                            id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                            label VARCHAR(64) NOT NULL,
                            note VARCHAR(64) NULL DEFAULT 'n'
                        )",
                    )
                    .execute(pool)
                    .await?;
                    // #2109: a procedure and a function — the ROUTINES
                    // decode path and the detail fetch need real rows.
                    // DETERMINISTIC keeps the function legal on a
                    // binlogged server (error 1418). #2109 review: the
                    // routine DDL goes through raw_sql (COM_QUERY) —
                    // MySQL rejects CREATE/DROP PROCEDURE and FUNCTION
                    // in the prepared protocol with error 1295; the
                    // compound BEGIN...END body is one statement, so
                    // raw_sql handles it.
                    sqlx::raw_sql(
                        "CREATE PROCEDURE IF NOT EXISTS create_tree_probe_proc()
                         BEGIN
                           SELECT 1;
                         END",
                    )
                    .execute(pool)
                    .await?;
                    // #2109 review: 1419 — CREATE FUNCTION also needs
                    // SUPER (or log_bin_trust_function_creators=1) on a
                    // binlogged server, which the non-SUPER `querya` user
                    // on CI and locally lacks; enable_function_creators
                    // above flipped the flag through root, and the
                    // function assertions degrade when even root cannot.
                    match sqlx::raw_sql(
                        "CREATE FUNCTION IF NOT EXISTS create_tree_probe_fn()
                         RETURNS INT
                         DETERMINISTIC
                         RETURN 1",
                    )
                    .execute(pool)
                    .await
                    {
                        Ok(_) => {}
                        // Error 1419 (binlogged CREATE FUNCTION without
                        // SUPER). The `DatabaseError` trait only exposes
                        // the SQLSTATE ("HY000"), so the guard matches
                        // the rendered server number — 1419 is the only
                        // SUPER-privilege rejection here (1418 was
                        // pre-empted by DETERMINISTIC).
                        Err(e) if e.to_string().contains("1419 (") => {
                            function_seeded = false;
                        }
                        Err(e) => return Err(e),
                    }
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(mysql_err)
            })
            .expect("seed probe table");

        // #2268's panic site: SCHEMA_NAME arrives as VARBINARY.
        let schemas = tree.list_children(None).expect("schemas decode");
        assert!(!schemas.is_empty(), "expected a non-system schema");

        let probe_schema = schemas
            .iter()
            .find(|s| s.name == session.database())
            .or_else(|| schemas.first())
            .expect("probe schema");
        let relations = tree
            .list_children(Some(&probe_schema.id))
            .expect("relations decode");
        let probe = relations
            .iter()
            .find(|r| r.name == "querya_tree_probe")
            .expect("probe table listed");
        assert!(matches!(probe.kind, SqlObjectKind::Table));

        // #2109: the routines surface next to the tables.
        let routine_proc = relations
            .iter()
            .find(|r| r.name == "create_tree_probe_proc")
            .expect("probe procedure listed");
        assert!(matches!(routine_proc.kind, SqlObjectKind::Procedure));
        let mut routine_fn: Option<SqlObjectNode> = None;
        if function_seeded {
            let found = relations
                .iter()
                .find(|r| r.name == "create_tree_probe_fn")
                .expect("probe function listed");
            assert!(matches!(found.kind, SqlObjectKind::Function));
            // #2109 review: Flutter's group order — Procedures lead
            // Functions (connections_panel_mysql.dart:546-566), not
            // alphabetical.
            assert!(
                relations.iter().position(|r| r.id == routine_proc.id)
                    < relations.iter().position(|r| r.id == found.id),
                "the procedure must be listed before the function"
            );
            routine_fn = Some(found.clone());
        } else {
            eprintln!(
                "skip the function assertions: no root could flip the trust flag (error 1419)"
            );
        }

        let columns = tree.list_children(Some(&probe.id)).expect("columns decode");
        let names: Vec<&str> = columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["id", "label", "note"]);

        let described = tree.describe(&probe.id).expect("describe decodes");
        assert_eq!(described.columns.len(), 3);
        let note = described
            .columns
            .iter()
            .find(|c| c.name == "note")
            .expect("note column");
        assert!(note.is_nullable);
        assert_eq!(note.default_value.as_deref(), Some("n"));
        assert_eq!(described.primary_keys, vec!["id".to_string()]);

        // #2100: the switcher's count batch decodes information_schema
        // like the tree — the probe table shows under its schema with a
        // table kind (TABLE_ROWS is an estimate, so its value is not
        // asserted; the flat mysql id carries no database segment).
        let counts = crate::connection::row_counts::mysql_counts(&session).expect("counts");
        let probe_count = counts
            .iter()
            .find(|c| c.name == "querya_tree_probe" && c.schema == probe_schema.name)
            .expect("probe table in the count batch");
        assert_eq!(probe_count.kind, SqlObjectKind::Table);
        assert_eq!(probe_count.database, None);

        // #2109: the routine detail resolves the SHOW CREATE definition.
        let detail =
            crate::connection::mysql_object_detail::fetch_detail(&session, &routine_proc.id)
                .expect("procedure detail");
        match detail {
            crate::connection::mysql_object_detail::MysqlObjectDetail::Routine {
                routine_type,
                definition,
                ..
            } => {
                assert_eq!(routine_type, "procedure");
                assert!(
                    definition.to_uppercase().contains("PROCEDURE"),
                    "definition lacks the CREATE keyword: {definition}",
                );
            }
        }

        // #2109 review: the function detail must resolve the DDL too —
        // both probes are named `create_*`, so the old column-0
        // CREATE-prefix scan would surface the routine's own name and
        // fail the FUNCTION keyword below.
        if let Some(routine_fn) = routine_fn {
            let fn_detail =
                crate::connection::mysql_object_detail::fetch_detail(&session, &routine_fn.id)
                    .expect("function detail");
            match fn_detail {
                crate::connection::mysql_object_detail::MysqlObjectDetail::Routine {
                    routine_type,
                    definition,
                    ..
                } => {
                    assert_eq!(routine_type, "function");
                    assert!(
                        definition.to_uppercase().contains("FUNCTION"),
                        "definition lacks the CREATE keyword: {definition}",
                    );
                }
            }
        }

        session
            .with_pool(|pool| {
                runtime::block_on(async {
                    // #2109 review: error 1295 again — the routine drops
                    // need the unprepared protocol too. The function is
                    // test-user-owned now (enable_function_creators
                    // flipped the trust flag), so the old owner-matched
                    // root fallback (error 1227) is gone; the
                    // not-seeded case settles on IF EXISTS.
                    sqlx::raw_sql("DROP PROCEDURE IF EXISTS create_tree_probe_proc")
                        .execute(pool)
                        .await?;
                    sqlx::raw_sql("DROP FUNCTION IF EXISTS create_tree_probe_fn")
                        .execute(pool)
                        .await?;
                    sqlx::query("DROP TABLE IF EXISTS querya_tree_probe")
                        .execute(pool)
                        .await?;
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(mysql_err)
            })
            .expect("drop probe table");
    }
}
