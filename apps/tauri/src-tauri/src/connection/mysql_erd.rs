//! MySQL ER catalog — mirrors Flutter `ErdCatalog` information_schema queries.
//!
//! MySQL ids stay flat (#2109): one pool serves every database of the
//! server, so the catalog reads the database the caller names (`schema` —
//! a MySQL tree object's database, the #2109 "an ERD from a table previews
//! that database" interaction) or, for the workspace-level call, the
//! connection's own (`DATABASE()`). Table names are unqualified either way,
//! so the focus neighbourhood works on bare names — the sqlite_erd shape.
//!
//! #2268: MySQL 8 reports information_schema strings as VARBINARY, so every
//! read goes through [`decode_text`] / [`decode_opt_text`] like the object
//! tree — a `Row::get::<String>` panic would take the app down under
//! `panic = "abort"`.

use super::erd::{non_empty, ErdColumn, ErdRelation, ErdSchema, ErdTable};
use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::mysql::{decode_opt_text, decode_text, MySqlPool};
use super::runtime;
use std::collections::{HashMap, HashSet};

/// Load tables + views + foreign keys for the ER canvas.
///
/// `schema` names the database to read (a MySQL tree object's database);
/// `None` keeps the connection's own. When `focus` is set, only the
/// neighbourhood within `depth` FK hops is kept.
pub fn load_schema(
    pool: &MySqlPool,
    schema: Option<&str>,
    focus: Option<&str>,
    depth: usize,
) -> ConnectionResult<ErdSchema> {
    let database = schema.map(str::to_owned);
    let relations = load_foreign_keys(pool, database.as_deref())?;
    let mut schema = ErdSchema {
        tables: load_tables(pool, database.as_deref())?,
        relations,
        truncated: false,
    };
    schema.mark_foreign_keys();
    schema.annotate_relations();

    if let Some(focus) = focus {
        let names = super::erd::neighbourhood(&schema.relations, focus, depth);
        // Always include focus even with zero FKs.
        let mut names = names;
        names.insert(focus.to_owned());
        schema.filter_tables(&names);
    }

    Ok(schema)
}

fn load_tables(
    pool: &MySqlPool,
    schema: Option<&str>,
) -> ConnectionResult<Vec<ErdTable>> {
    // #2267: the hand-off future must be Send + 'static — the pool handle
    // and the database name are owned for the read.
    let pool = pool.clone();
    let schema = schema.map(str::to_owned);
    let unique = unique_single_column(&pool, schema.clone())?;
    runtime::block_on_handed_off(async move {
        // One pass: every BASE TABLE / VIEW of the database with its
        // columns (Flutter `ErdCatalog.columnsSql` parity; the COLUMNS↔TABLES
        // join mirrors the tree's — COLUMNS has no TABLE_TYPE).
        let rows = sqlx::query(
            "SELECT T.TABLE_NAME,
                    T.TABLE_TYPE,
                    C.COLUMN_NAME,
                    C.COLUMN_TYPE,
                    C.IS_NULLABLE,
                    C.COLUMN_KEY,
                    C.COLUMN_DEFAULT,
                    C.EXTRA,
                    C.COLUMN_COMMENT,
                    T.TABLE_COMMENT
             FROM information_schema.TABLES T
             JOIN information_schema.COLUMNS C
               ON C.TABLE_SCHEMA = T.TABLE_SCHEMA
              AND BINARY C.TABLE_NAME = T.TABLE_NAME
             WHERE T.TABLE_SCHEMA = COALESCE(?, DATABASE())
               AND T.TABLE_TYPE IN ('BASE TABLE', 'VIEW')
             ORDER BY T.TABLE_NAME, C.ORDINAL_POSITION",
        )
        .bind(&schema)
        .fetch_all(&pool)
        .await
        .map_err(mysql_err)?;

        // Group by (table, type) — the map is the safe container: the
        // ORDER BY's case-insensitive collation can interleave case-tied
        // names (`Users`/`users`), breaking any contiguity assumption.
        // Column order inside a table is the rows' own arrival order —
        // the query sorts by ORDINAL_POSITION.
        //
        // #2282 collision pair: base tables and views share the DDL
        // namespace, so identical names are impossible — but the I_S
        // collation is case-insensitive, so a case-variant pair (`Dup`/
        // `dup`) can coexist. The join's `BINARY` name comparison keeps
        // each entry's columns its OWN object's (a CI join would union
        // both objects' columns into each entry, and the duplicate
        // column rows would then be an arrival-order first match).
        let mut grouped: HashMap<(String, bool), (Vec<ErdColumn>, Option<String>)> =
            HashMap::new();
        for r in rows {
            let table_name = text(&r, 0)?;
            let is_view = text(&r, 1)? == "VIEW";
            let column_name = text(&r, 2)?;
            let column_type = text(&r, 3)?;
            let column = ErdColumn {
                name: column_name.clone(),
                data_type: column_type.clone(),
                is_primary_key: !is_view && text(&r, 5)? == "PRI",
                is_foreign_key: false,
                // Views report their own nullability; the ER card shows them
                // as nullable like the sqlite/pg catalogs do.
                is_nullable: is_view || text(&r, 4)? == "YES",
                // Single-column unique index (not the PK) — the 1:1 hint
                // (sqlite_erd's `unique_column_names` / the pg catalog's
                // unique-index EXISTS, in the STATISTICS shape). Gated on
                // the table type: a view sharing a table's name (#2282)
                // must not inherit the table's unique columns.
                is_unique: !is_view && unique.contains(&(table_name.clone(), column_name.clone())),
                default_value: opt_text(&r, 6)?,
                is_identity: !is_view && text(&r, 7)?.contains("auto_increment"),
                comment: non_empty(opt_text(&r, 8)?),
                // The labels of an `enum('a','b')` column, parsed from the
                // type text already selected — no second query (#2488).
                enum_values: parse_mysql_enum(&column_type),
                domain_base: None,
            };
            // The table comment (#1279): the first non-empty one of the
            // object's rows — every row of an object carries the same text.
            let entry = grouped.entry((table_name.clone(), is_view)).or_default();
            if entry.1.is_none() {
                entry.1 = non_empty(opt_text(&r, 9)?);
            }
            entry.0.push(column);
        }
        let mut tables: Vec<ErdTable> = grouped
            .into_iter()
            .map(|((name, is_view), (columns, comment))| ErdTable {
                name,
                schema: None,
                columns,
                is_view,
                comment,
            })
            .collect();
        tables.sort_by(|a, b| {
            a.name
                .cmp(&b.name)
                .then_with(|| a.is_view.cmp(&b.is_view))
        });
        Ok(tables)
    })
}

/// `(table, column)` pairs carrying a single-column UNIQUE index that is not
/// the primary key — the 1:1 hint for relations. GROUP BY the index: a
/// multi-column unique index has COUNT > 1 and is dropped; MIN(COLUMN_NAME)
/// of the survivor is its one column (NULL for an expression index — skipped).
fn unique_single_column(
    pool: &MySqlPool,
    schema: Option<String>,
) -> ConnectionResult<HashSet<(String, String)>> {
    // #2267: the hand-off future must be Send + 'static.
    let pool = pool.clone();
    runtime::block_on_handed_off(async move {
        let rows = sqlx::query(
            "SELECT S.TABLE_NAME, MIN(S.COLUMN_NAME) AS COLUMN_NAME
             FROM information_schema.STATISTICS S
             WHERE S.TABLE_SCHEMA = COALESCE(?, DATABASE())
               AND S.NON_UNIQUE = 0
               AND S.INDEX_NAME <> 'PRIMARY'
             GROUP BY S.TABLE_NAME, S.INDEX_NAME
             HAVING COUNT(*) = 1",
        )
        .bind(&schema)
        .fetch_all(&pool)
        .await
        .map_err(mysql_err)?;
        let mut out = HashSet::new();
        for r in rows {
            let table = text(&r, 0)?;
            if let Some(column) = opt_text(&r, 1)? {
                out.insert((table, column));
            }
        }
        Ok(out)
    })
}

fn load_foreign_keys(
    pool: &MySqlPool,
    schema: Option<&str>,
) -> ConnectionResult<Vec<ErdRelation>> {
    // #2267: the hand-off future must be Send + 'static.
    let pool = pool.clone();
    let schema = schema.map(str::to_owned);
    runtime::block_on_handed_off(async move {
        // One row per FK column pair (Flutter `ErdCatalog.foreignKeysSql`
        // parity); ORDINAL_POSITION orders a composite key's pairs. The
        // referenced side is scoped to the SAME database: a cross-database
        // FK's target is not in this catalog, and leaving the edge in would
        // mis-attribute it to a same-named local table in
        // `annotate_relations`.
        let rows = sqlx::query(
            "SELECT K.TABLE_NAME,
                    K.COLUMN_NAME,
                    K.REFERENCED_TABLE_NAME,
                    K.REFERENCED_COLUMN_NAME
             FROM information_schema.KEY_COLUMN_USAGE K
             WHERE K.TABLE_SCHEMA = COALESCE(?, DATABASE())
               AND K.REFERENCED_TABLE_SCHEMA = K.TABLE_SCHEMA
             ORDER BY K.TABLE_NAME, K.ORDINAL_POSITION",
        )
        .bind(&schema)
        .fetch_all(&pool)
        .await
        .map_err(mysql_err)?;
        rows.into_iter()
            .map(|r| {
                Ok(ErdRelation {
                    from_table: text(&r, 0)?,
                    from_column: text(&r, 1)?,
                    to_table: text(&r, 2)?,
                    to_column: text(&r, 3)?,
                    optional: false,
                    one_to_one: false,
                })
            })
            .collect::<ConnectionResult<Vec<_>>>()
    })
}

fn mysql_err(e: impl ToString) -> ConnectionError {
    ConnectionError::driver(DriverKind::Mysql, e.to_string())
}

/// The labels of a MySQL `enum('a','b')` column type, in declaration
/// order — quote-escape aware (`''` inside a label stands for one quote),
/// Flutter `_enumValues` parity (#1280, #2488). Any other type reads as no
/// labels.
fn parse_mysql_enum(column_type: &str) -> Vec<String> {
    let t = column_type.trim();
    if !t.to_ascii_lowercase().starts_with("enum(") || !t.ends_with(')') {
        return Vec::new();
    }
    let body = &t[5..t.len() - 1];
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    let mut chars = body.char_indices().peekable();
    while let Some((_, ch)) = chars.next() {
        if in_quote {
            if ch == '\'' {
                if chars.peek().is_some_and(|(_, next)| *next == '\'') {
                    // An escaped quote — one label character, not a close.
                    cur.push('\'');
                    chars.next();
                } else {
                    in_quote = false;
                    out.push(std::mem::take(&mut cur));
                }
            } else {
                cur.push(ch);
            }
        } else if ch == '\'' {
            in_quote = true;
        }
    }
    out
}

/// [`decode_text`](super::mysql::decode_text) mapped into the connection's
/// error taxonomy (#2268).
fn text(row: &sqlx::mysql::MySqlRow, index: usize) -> ConnectionResult<String> {
    decode_text(row, index).map_err(mysql_err)
}

/// [`decode_opt_text`](super::mysql::decode_opt_text) for a nullable column.
fn opt_text(row: &sqlx::mysql::MySqlRow, index: usize) -> ConnectionResult<Option<String>> {
    decode_opt_text(row, index).map_err(mysql_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::mysql::{open_mysql, MysqlConnectParams, MysqlSession};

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

    /// Seeds the probe fixture under [prefix] (drop-first so a re-run stays
    /// deterministic) and returns a live session. Per-test prefixes keep the
    /// parallel test threads off each other's tables — a shared fixture's
    /// DROP can otherwise land inside the other test's seed→read window.
    fn seed_session(prefix: &str) -> Option<MysqlSession> {
        let params = live_params()?;
        let session = match open_mysql(params) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip mysql erd live test: {e}");
                return None;
            }
        };
        let (users, orders, view) = (
            format!("{prefix}_users"),
            format!("{prefix}_orders"),
            format!("{prefix}_v"),
        );
        // Built before the hand-off: the async block owns its statements.
        let stmts = [
            format!("DROP VIEW IF EXISTS {view}"),
            format!("DROP VIEW IF EXISTS {prefix}_Dup"),
            format!("DROP TABLE IF EXISTS {orders}"),
            format!("DROP TABLE IF EXISTS {prefix}_dup"),
            format!("DROP TABLE IF EXISTS {users}"),
            // #2488: the comment columns (#1279) and the MySQL enum labels
            // (#1280) — an escaped quote inside a label (`paid''due`).
            format!(
                "CREATE TABLE {users} (
                    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                    email VARCHAR(191) NOT NULL UNIQUE COMMENT 'contact email'
                ) COMMENT='seeded people'"
            ),
            format!(
                "CREATE TABLE {orders} (
                    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                    user_id INT NOT NULL,
                    note VARCHAR(64) NULL DEFAULT 'n',
                    state ENUM('new', 'paid''due') NOT NULL COMMENT 'order state',
                    CONSTRAINT fk_{prefix}_orders_user
                        FOREIGN KEY (user_id) REFERENCES {users} (id)
                )"
            ),
            // The #2282 collision pair: base tables and views share the
            // DDL namespace, so identical names are impossible (1050) — the
            // pair MySQL CAN express is a case variant, which the I_S
            // collation still pairs.
            format!(
                "CREATE TABLE {prefix}_dup (id INT NOT NULL PRIMARY KEY, note VARCHAR(64) NULL)"
            ),
            format!(
                "CREATE VIEW {view} AS
                    SELECT id, email FROM {users}"
            ),
            format!("CREATE VIEW {prefix}_Dup AS SELECT id FROM {users}"),
        ];
        session
            .with_pool(|pool| {
                let pool = pool.clone();
                runtime::block_on_handed_off(async move {
                    for stmt in &stmts {
                        sqlx::query(sqlx::AssertSqlSafe(stmt.as_str()))
                            .execute(&pool)
                            .await
                            .map_err(mysql_err)?;
                    }
                    Ok::<(), ConnectionError>(())
                })
            })
            .expect("seed erd probe");
        Some(session)
    }

    fn erd(
        session: &MysqlSession,
        schema: Option<&str>,
        focus: Option<&str>,
    ) -> ConnectionResult<ErdSchema> {
        session.with_pool(|pool| {
            let pool = pool.clone();
            let schema = schema.map(str::to_owned);
            let focus = focus.map(str::to_owned);
            runtime::block_on_handed_off(async move {
                load_schema(&pool, schema.as_deref(), focus.as_deref(), 1)
            })
        })
    }

    /// information_schema query path: tables + columns + FK edges from the
    /// seeded fixture, with the same column flags the pg/sqlite catalogs
    /// produce (#2095).
    #[test]
    fn live_mysql_erd_renders_catalog() {
        let Some(session) = seed_session("querya_erd_cat") else {
            return;
        };
        let schema = erd(&session, None, None).expect("erd catalog");

        let users = schema
            .tables
            .iter()
            .find(|t| t.name == "querya_erd_cat_users")
            .expect("users");
        let id = users
            .columns
            .iter()
            .find(|c| c.name == "id")
            .expect("id");
        assert!(id.is_primary_key, "id is the PK");
        assert!(id.is_identity, "AUTO_INCREMENT is an identity");
        let email = users
            .columns
            .iter()
            .find(|c| c.name == "email")
            .expect("email");
        assert!(email.is_unique, "UNIQUE index marks the column");
        assert!(!email.is_nullable);
        // #2488: catalog comments (#1279) and the enum labels (#1280).
        assert_eq!(email.comment.as_deref(), Some("contact email"));
        assert_eq!(users.comment.as_deref(), Some("seeded people"));

        let orders = schema
            .tables
            .iter()
            .find(|t| t.name == "querya_erd_cat_orders")
            .expect("orders");
        let user_id = orders
            .columns
            .iter()
            .find(|c| c.name == "user_id")
            .expect("user_id");
        assert!(user_id.is_foreign_key, "the FK column is flagged");
        let note = orders
            .columns
            .iter()
            .find(|c| c.name == "note")
            .expect("note");
        assert!(note.is_nullable);
        // MySQL 8 reports COLUMN_DEFAULT unquoted (`n`, not `'n'`).
        assert_eq!(note.default_value.as_deref(), Some("n"));
        // #2488: the enum labels parse from the COLUMN_TYPE text, the
        // comment is the column's (#1279).
        let state = orders
            .columns
            .iter()
            .find(|c| c.name == "state")
            .expect("state");
        assert_eq!(state.enum_values, ["new", "paid'due"]);
        assert_eq!(state.comment.as_deref(), Some("order state"));
        assert!(id.enum_values.is_empty(), "INT has no labels");

        let rel = schema
            .relations
            .iter()
            .find(|r| r.from_table == "querya_erd_cat_orders")
            .expect("fk edge");
        assert_eq!(rel.from_column, "user_id");
        assert_eq!(rel.to_table, "querya_erd_cat_users");
        assert_eq!(rel.to_column, "id");

        // The view renders with nullable columns and no keys.
        let view = schema
            .tables
            .iter()
            .find(|t| t.name == "querya_erd_cat_v")
            .expect("view");
        assert!(view.is_view);
        assert!(!view.columns.is_empty());
        assert!(view.columns.iter().all(|c| c.is_nullable && !c.is_primary_key));

        // The #2282 collision pair: a case variant the I_S collation pairs
        // — both entries render, keyed apart by their exact names, and the
        // BINARY join attributes each entry ONLY its own object's columns
        // (the view's `id` is its own; the table's `note` must not leak
        // into it). The annotation side is pinned by
        // `same_name_table_view_prefers_table` in erd.rs.
        let dup_table = schema
            .tables
            .iter()
            .find(|t| t.name == "querya_erd_cat_dup" && !t.is_view)
            .expect("dup table entry");
        assert!(dup_table.columns.iter().any(|c| c.name == "note"));
        let dup_view = schema
            .tables
            .iter()
            .find(|t| t.name == "querya_erd_cat_Dup" && t.is_view)
            .expect("dup view entry");
        assert!(dup_view.columns.iter().any(|c| c.name == "id"));
        assert!(!dup_view.columns.iter().any(|c| c.name == "note"));

        // The explicit-database path (#2109's sibling-database interaction):
        // naming the connection's own database returns the same catalog the
        // `None` fallback reads. Compared over this test's own fixture — the
        // parallel test's seed can move its tables between the two reads.
        let explicit =
            erd(&session, Some(session.database()), None).expect("explicit database");
        let cat_names = |s: &ErdSchema| {
            let mut v: Vec<String> = s
                .tables
                .iter()
                .map(|t| t.name.clone())
                .filter(|n| n.starts_with("querya_erd_cat_"))
                .collect();
            v.sort_unstable();
            v
        };
        assert_eq!(cat_names(&schema), cat_names(&explicit));
    }

    /// Interaction parity: the focus neighbourhood keeps the FK-adjacent
    /// tables and drops the rest — the sqlite_erd behaviour (#2095). The
    /// other test's fixture shares the database, so the cut must be exact.
    #[test]
    fn live_mysql_erd_neighbourhood_focus() {
        let Some(session) = seed_session("querya_erd_foc") else {
            return;
        };
        let schema =
            erd(&session, None, Some("querya_erd_foc_orders")).expect("neighbourhood");
        let names: HashSet<_> = schema.tables.iter().map(|t| t.name.as_str()).collect();
        assert!(names.contains("querya_erd_foc_users"));
        assert!(names.contains("querya_erd_foc_orders"));
        // No FK touches the view.
        assert!(!names.contains("querya_erd_foc_v"));
        // The other test's fixture is not FK-adjacent to the focus.
        assert!(!names.contains("querya_erd_cat_orders"));
        assert!(schema
            .relations
            .iter()
            .all(|r| names.contains(r.from_table.as_str())
                && names.contains(r.to_table.as_str())));
    }
}
#[cfg(test)]
mod parse_tests {
    use super::parse_mysql_enum;

    /// #2488: the labels of `enum('a','b')` in declaration order, an
    /// escaped quote one label character, anything else no labels —
    /// Flutter `_enumValues` parity.
    #[test]
    fn parses_enum_labels() {
        assert_eq!(parse_mysql_enum("enum('a','b')"), ["a", "b"]);
        assert_eq!(parse_mysql_enum("enum('it''s','x')"), ["it's", "x"]);
        assert_eq!(parse_mysql_enum("ENUM('A')"), ["A"]);
        assert!(parse_mysql_enum("varchar(191)").is_empty());
        assert!(parse_mysql_enum("set('a','b')").is_empty());
        assert!(parse_mysql_enum("enum()").is_empty());
    }
}
