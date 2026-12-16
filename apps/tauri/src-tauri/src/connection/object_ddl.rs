//! Table/view DDL text (#2104) — the Flutter DDL dialog parity.
//!
//! SQLite stores the original `CREATE` text in `sqlite_master.sql`
//! (Flutter `SqliteConnection.getObjectDdl`); MySQL answers `SHOW CREATE`;
//! Postgres keeps no CREATE text for tables, so its table DDL is assembled
//! from the catalog (an "approx." DDL in the house style — the sequence
//! view labels its generated DDL the same way), and views come from
//! `pg_get_viewdef`.

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::mysql::{decode_text, MysqlSession};
use super::object_tree::{parse_object_id, ParsedObjectId, SqlObjectKind};
use super::postgres::PostgresSession;
use super::runtime;
use rusqlite::OptionalExtension;
use sqlx::{AssertSqlSafe, Row};

fn pg_err(message: impl std::fmt::Display) -> ConnectionError {
    ConnectionError::driver(DriverKind::Postgres, message.to_string())
}

fn mysql_err(message: impl std::fmt::Display) -> ConnectionError {
    ConnectionError::driver(DriverKind::Mysql, message.to_string())
}

fn no_definition(name: &str) -> String {
    format!("-- No definition found for {name}")
}

/// `"schema"."name"` — the display form every DDL header carries.
/// #2472: pub(crate) — the sequence viewer's CREATE header shares it.
pub(crate) fn pg_ident(schema: &str, name: &str) -> String {
    format!("{}.{}", pg_quoted(schema), pg_quoted(name))
}

/// #2472: shared with the object-detail viewer — every DDL header
/// (CREATE SEQUENCE included) quotes its identifiers.
pub(crate) fn pg_quoted(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

/// SQLite: the stored `sqlite_master.sql` — the exact DDL Flutter shows.
/// A missing or NULL entry answers Flutter's fallback comment instead of
/// an error: the dialog is a viewer, not a gate.
pub fn sqlite_object_ddl(
    conn: &rusqlite::Connection,
    object_id: &str,
) -> ConnectionResult<String> {
    let ParsedObjectId::Relation { name, .. } = parse_object_id(object_id)? else {
        return Err(ConnectionError::invalid_config(
            "object ddl requires a table or view id",
        ));
    };
    // rusqlite's `optional()` maps the no-rows error to `Ok(None)` — the
    // stored `sql` is itself nullable, hence the double option.
    let ddl = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE name = ?1",
            [name.as_str()],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .unwrap_or_else(|| no_definition(&name));
    Ok(ddl)
}

/// MySQL: `SHOW CREATE TABLE` / `SHOW CREATE VIEW`. The CREATE column is
/// index 1 for both shapes (`Table`/`Create Table`; `View`/`Create View` +
/// the charset columns) — unlike the routine shapes, whose DDL rides
/// column 2 (mysql_object_detail.rs).
pub fn mysql_object_ddl(session: &MysqlSession, object_id: &str) -> ConnectionResult<String> {
    let (kind_word, schema, name) = match parse_object_id(object_id)? {
        ParsedObjectId::Relation {
            kind: SqlObjectKind::View,
            schema,
            name,
            ..
        } => ("VIEW", schema, name),
        ParsedObjectId::Relation { schema, name, .. } => ("TABLE", schema, name),
        _ => {
            return Err(ConnectionError::invalid_config(
                "object ddl requires a table or view id",
            ))
        }
    };
    let schema = schema.to_owned();
    let name = name.to_owned();
    session.with_pool(|pool| {
        let pool = pool.clone();
        runtime::block_on_handed_off(async move {
            let rows = sqlx::query(AssertSqlSafe(format!(
                "SHOW CREATE {kind_word} `{}`.`{}`",
                schema.replace('`', "``"),
                name.replace('`', "``"),
            )))
            .fetch_all(&pool)
            .await
            .map_err(mysql_err)?;
            let row =
                rows.first()
                    .ok_or_else(|| mysql_err(format!("SHOW CREATE {kind_word} returned no row")))?;
            decode_text(row, 1)
                .map_err(|e| mysql_err(format!("SHOW CREATE {kind_word}: {e}")))
        })
    })
}

/// Postgres: views via `pg_get_viewdef`, tables assembled from the catalog.
pub fn postgres_object_ddl(
    session: &PostgresSession,
    object_id: &str,
) -> ConnectionResult<String> {
    let ParsedObjectId::Relation {
        database,
        kind,
        schema,
        name,
        ..
    } = parse_object_id(object_id)?
    else {
        return Err(ConnectionError::invalid_config(
            "object ddl requires a table or view id",
        ));
    };
    let db = database.unwrap_or_else(|| session.database().to_owned());
    let schema = schema.to_owned();
    let name = name.to_owned();
    let session = session.clone_handle();
    runtime::block_on_handed_off(async move {
        let pool = session.pool_for(&db).await?;
        if matches!(
            kind,
            SqlObjectKind::View | SqlObjectKind::MaterializedView
        ) {
            let keyword = if kind == SqlObjectKind::MaterializedView {
                "MATERIALIZED VIEW"
            } else {
                "VIEW"
            };
            let def = sqlx::query(
                "SELECT pg_get_viewdef(c.oid, true)::text
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1 AND c.relname = $2",
            )
            .bind(&schema)
            .bind(&name)
            .fetch_optional(&pool)
            .await
            .map_err(pg_err)?
            .map(|r| r.try_get::<String, _>(0))
            .transpose()
            .map_err(pg_err)?;
            return Ok(match def {
                Some(def) => format!(
                    "CREATE {keyword} {} AS\n{}",
                    pg_ident(&schema, &name),
                    def.trim()
                ),
                None => no_definition(&name),
            });
        }
        fetch_table_ddl(&pool, &schema, &name).await
    })
}

async fn fetch_table_ddl(
    pool: &sqlx::PgPool,
    schema: &str,
    name: &str,
) -> ConnectionResult<String> {
    let cols = sqlx::query(
        "SELECT a.attname,
                format_type(a.atttypid, a.atttypmod),
                a.attnotnull,
                COALESCE(a.attidentity::text, ''),
                pg_get_expr(d.adbin, d.adrelid)
         FROM pg_attribute a
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2
           AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attnum",
    )
    .bind(schema)
    .bind(name)
    .fetch_all(pool)
    .await
    .map_err(pg_err)?;
    if cols.is_empty() {
        return Ok(no_definition(name));
    }
    // PRIMARY KEY, UNIQUE, FOREIGN KEY, CHECK — the constraint lines follow
    // the column lines (pg_dump order).
    let constraints: Vec<String> = sqlx::query(
        "SELECT pg_get_constraintdef(x.oid)::text
         FROM pg_constraint x
         JOIN pg_class c ON c.oid = x.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2
           AND x.contype IN ('p', 'u', 'f', 'c')
         ORDER BY CASE x.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1
                                 WHEN 'f' THEN 2 ELSE 3 END, x.conname",
    )
    .bind(schema)
    .bind(name)
    .fetch_all(pool)
    .await
    .map_err(pg_err)?
    .into_iter()
    .map(|r| r.get::<String, _>(0))
    .collect();

    let columns: Vec<ColumnLine> = cols
        .iter()
        .map(|row| ColumnLine {
            name: row.get(0),
            data_type: row.get(1),
            not_null: row.get(2),
            identity: row.get(3),
            default_expr: row.get(4),
        })
        .collect();
    Ok(assemble_table_ddl(schema, name, &columns, &constraints))
}

/// One `pg_attribute` row as the assembler consumes it.
struct ColumnLine {
    name: String,
    data_type: String,
    not_null: bool,
    /// `attidentity` as text — `a` / `d` / `""`.
    identity: String,
    default_expr: Option<String>,
}

/// Render the CREATE TABLE text: column lines (type, NOT NULL, DEFAULT or
/// the identity clause) followed by the constraint defs. Pure — the live
/// query only feeds it rows.
fn assemble_table_ddl(
    schema: &str,
    name: &str,
    columns: &[ColumnLine],
    constraints: &[String],
) -> String {
    let mut lines = Vec::with_capacity(columns.len() + constraints.len());
    for col in columns {
        let mut line = format!("    {} {}", pg_quoted(&col.name), col.data_type);
        if col.not_null {
            line.push_str(" NOT NULL");
        }
        match col.identity.as_str() {
            "a" => line.push_str(" GENERATED ALWAYS AS IDENTITY"),
            "d" => line.push_str(" GENERATED BY DEFAULT AS IDENTITY"),
            // Not an identity column — a stored default rides the line.
            _ => {
                if let Some(expr) = col.default_expr.as_deref().filter(|e| !e.trim().is_empty()) {
                    line.push_str(&format!(" DEFAULT {expr}"));
                }
            }
        }
        lines.push(line);
    }
    lines.extend(constraints.iter().map(|def| format!("    {def}")));
    format!(
        "CREATE TABLE {} (\n{}\n)",
        pg_ident(schema, name),
        lines.join(",\n")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::manager::{
        ConnectionConfig, ConnectionManager, ConnectionRegistry, ConnectionSession,
    };
    use crate::connection::mysql::{open_mysql, MysqlConnectParams};
    use crate::connection::object_tree::relation_id;
    use crate::connection::postgres::{open_postgres, PostgresConnectParams};
    use rusqlite::Connection;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_db() -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("querya_obj_ddl_{nanos}.db"))
    }

    #[test]
    fn sqlite_ddl_returns_the_stored_create_text() {
        let path = temp_db();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE users (
                   id INTEGER PRIMARY KEY,
                   name TEXT NOT NULL DEFAULT 'anon'
                 );
                 CREATE VIEW v_users AS SELECT id FROM users;",
            )
            .unwrap();
        }
        let reg = ConnectionRegistry::with_builtin_drivers();
        let id = reg
            .connect(ConnectionConfig::Sqlite {
                path: path.to_string_lossy().into(),
                id: None,
                read_only: false,
            })
            .unwrap();
        let ddl = reg
            .object_ddl(&id, "sqlite:table:main:users")
            .expect("table ddl");
        assert!(ddl.contains("CREATE TABLE users"), "{ddl}");
        assert!(ddl.contains("DEFAULT 'anon'"), "{ddl}");

        let view = reg
            .object_ddl(&id, "sqlite:view:main:v_users")
            .expect("view ddl");
        assert!(view.contains("CREATE VIEW v_users"), "{view}");

        let missing = reg
            .object_ddl(&id, "sqlite:table:main:nope")
            .expect("missing falls back");
        assert_eq!(missing, "-- No definition found for nope");

        reg.disconnect(&id).unwrap();
        let _ = std::fs::remove_file(&path);
    }

    /// Live-server tests mirror postgres_object_detail / mysql_object_tree:
    /// env overrides, and every skip echoes its reason.
    fn live_pg_session() -> Option<PostgresSession> {
        if std::env::var_os("QUERYA_SKIP_PG").is_some() {
            eprintln!("skip postgres ddl live test (QUERYA_SKIP_PG)");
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
                eprintln!("skip postgres ddl live test: {e}");
                None
            }
        }
    }

    #[test]
    fn live_pg_table_and_view_ddl() {
        let Some(session) = live_pg_session() else { return };
        let table = "querya_ddl_live";
        let view = "querya_ddl_live_v";
        let db = session.database().to_owned();
        let cleanup_db = db.clone();
        let seed = session.clone_handle();
        runtime::block_on_handed_off(async move {
            let pool = seed.pool_for(&db).await.expect("pool");
            for stmt in [
                "DROP VIEW IF EXISTS querya_ddl_live_v",
                "DROP TABLE IF EXISTS querya_ddl_live",
                "CREATE TABLE querya_ddl_live (id integer PRIMARY KEY, note text DEFAULT 'x')",
                "CREATE VIEW querya_ddl_live_v AS SELECT id FROM querya_ddl_live",
            ] {
                sqlx::query(stmt).execute(&pool).await.expect("seed");
            }
        });

        let table_id = relation_id(
            DriverKind::Postgres,
            None,
            SqlObjectKind::Table,
            "public",
            table,
        );
        let ddl = postgres_object_ddl(&session, &table_id).expect("table ddl");
        assert!(
            ddl.starts_with("CREATE TABLE \"public\".\"querya_ddl_live\""),
            "{ddl}"
        );
        assert!(ddl.contains("PRIMARY KEY (id)"), "{ddl}");
        assert!(ddl.contains("DEFAULT 'x'"), "{ddl}");

        let view_id = relation_id(
            DriverKind::Postgres,
            None,
            SqlObjectKind::View,
            "public",
            view,
        );
        let view_ddl = postgres_object_ddl(&session, &view_id).expect("view ddl");
        assert!(
            view_ddl.starts_with("CREATE VIEW \"public\".\"querya_ddl_live_v\""),
            "{view_ddl}"
        );
        assert!(view_ddl.contains("SELECT"), "{view_ddl}");

        let cleanup = session.clone_handle();
        runtime::block_on_handed_off(async move {
            let pool = cleanup.pool_for(&cleanup_db).await.expect("pool");
            for stmt in [
                "DROP VIEW IF EXISTS querya_ddl_live_v",
                "DROP TABLE IF EXISTS querya_ddl_live",
            ] {
                sqlx::query(stmt).execute(&pool).await.expect("cleanup");
            }
        });
        session.disconnect().ok();
    }

    fn live_mysql_session() -> Option<MysqlSession> {
        if std::env::var_os("QUERYA_SKIP_MYSQL").is_some() {
            eprintln!("skip mysql ddl live test (QUERYA_SKIP_MYSQL)");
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
        match open_mysql(MysqlConnectParams {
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
                eprintln!("skip mysql ddl live test: {e}");
                None
            }
        }
    }

    #[test]
    fn live_mysql_table_ddl() {
        let Some(session) = live_mysql_session() else { return };
        let table = "querya_ddl_live";
        let db = session.database().to_owned();

        session
            .with_pool(|pool| {
                let table = table.to_owned();
                runtime::block_on(async {
                    sqlx::query(AssertSqlSafe(format!("DROP TABLE IF EXISTS {table}")))
                        .execute(pool)
                        .await?;
                    sqlx::query(AssertSqlSafe(format!(
                        "CREATE TABLE {table} (id int PRIMARY KEY, note varchar(20))"
                    )))
                    .execute(pool)
                    .await?;
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(mysql_err)
            })
            .expect("seed");

        let table_id =
            relation_id(DriverKind::Mysql, None, SqlObjectKind::Table, &db, table);
        let ddl = mysql_object_ddl(&session, &table_id).expect("table ddl");
        assert!(ddl.contains("CREATE TABLE"), "{ddl}");
        assert!(ddl.contains("`id` int"), "{ddl}");

        session
            .with_pool(|pool| {
                let table = table.to_owned();
                runtime::block_on(async {
                    sqlx::query(AssertSqlSafe(format!("DROP TABLE IF EXISTS {table}")))
                        .execute(pool)
                        .await?;
                    Ok::<(), sqlx::Error>(())
                })
                .map_err(mysql_err)
            })
            .expect("cleanup");
        session.disconnect().ok();
    }

    /// The pg table assembler is pure — pin the rendered shape without a
    /// live server (identity, default, NOT NULL, constraint ordering).
    #[test]
    fn pg_table_assembler_shape() {
        let columns = vec![
            ColumnLine {
                name: "id".into(),
                data_type: "integer".into(),
                not_null: true,
                identity: "a".into(),
                default_expr: None,
            },
            ColumnLine {
                name: "total".into(),
                data_type: "numeric(10, 2)".into(),
                not_null: true,
                identity: String::new(),
                default_expr: Some("0".into()),
            },
            ColumnLine {
                name: "note".into(),
                data_type: "text".into(),
                not_null: false,
                identity: String::new(),
                default_expr: None,
            },
        ];
        let ddl = assemble_table_ddl(
            "shop",
            "orders",
            &columns,
            &["PRIMARY KEY (id)".to_string()],
        );
        // The `\` line-continuations keep the source readable; the four
        // indent spaces before each `\` are part of the string.
        let expected = "CREATE TABLE \"shop\".\"orders\" (\n    \
            \"id\" integer NOT NULL GENERATED ALWAYS AS IDENTITY,\n    \
            \"total\" numeric(10, 2) NOT NULL DEFAULT 0,\n    \
            \"note\" text,\n    PRIMARY KEY (id)\n)";
        assert_eq!(ddl, expected, "{ddl}");
    }
}
