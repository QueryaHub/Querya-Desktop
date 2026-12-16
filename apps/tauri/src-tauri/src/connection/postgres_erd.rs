//! PostgreSQL ER catalog — mirrors Flutter `ErdCatalog` pg_catalog queries.

use super::erd::{non_empty, ErdColumn, ErdRelation, ErdSchema, ErdTable};
use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::runtime;
use sqlx::{PgPool, Row};
use std::collections::HashSet;

/// #2651 — a bare focus resolved against the loaded table names: the tree
/// selects by `name` while the catalog qualifies cross-schema names, and a
/// bare focus that meets only qualified names must resolve to them or the
/// neighbourhood filter empties the whole catalog.
///
/// #2702 — `hint` is the schema the tree node lives in (the caller already
/// has it): a bare name that exists in SEVERAL schemas resolves to the
/// hinted one, not the first in load order. A hint matching no loaded table
/// falls back to the first match (the old #2651 behaviour).
pub fn resolve_focus(tables: &[ErdTable], focus: &str, hint: Option<&str>) -> String {
    if focus.contains('.') {
        return focus.to_owned();
    }
    if let Some(hint) = hint {
        let qualified = format!("{hint}.{focus}");
        if tables.iter().any(|t| t.name == qualified) {
            return qualified;
        }
    }
    tables
        .iter()
        .find(|t| t.name == focus || t.name.ends_with(&format!(".{focus}")))
        .map(|t| t.name.clone())
        .unwrap_or_else(|| focus.to_owned())
}

/// Load tables of `schema`, or **all user schemas** when `schema` is `None`.
///
/// When `focus` is set, only the neighbourhood within `depth` FK hops is kept.
/// Focus may be `table`, `schema.table`, or a BARE name with `focus_schema`
/// (#2702 — the tree's schema hint disambiguates a name that exists in
/// several schemas; without it the bare focus resolves to the first in
/// load order).
#[allow(clippy::too_many_arguments)]
pub fn load_schema(
    pool: &PgPool,
    schema: Option<&str>,
    focus: Option<&str>,
    focus_schema: Option<&str>,
    depth: usize,
) -> ConnectionResult<ErdSchema> {
    // #2702: ONE pool checkout for the whole catalog — the four separate
    // checkouts let DDL between them mix catalog snapshots (a stale name
    // silently filtered, a fresh table missing columns), and
    // current_schema() could differ between connections.
    let pool = pool.clone();
    let batch_pool = pool.clone();
    let schema_name = schema.map(str::to_owned);
    let focus_owned = focus.map(str::to_owned);
    let focus_schema_owned = focus_schema.map(str::to_owned);
    let (relations, mut tables, current_schema) =
        runtime::block_on_handed_off(async move {
            let mut conn = pool.acquire().await.map_err(pg_err)?;
            // The connection's own default schema — read once, used for
            // every bare name below (#2702 m4).
            let current: String =
                sqlx::query_scalar("SELECT current_schema()")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(pg_err)?;
            let relations = load_foreign_keys(&mut *conn, &current).await?;
            let tables =
                load_tables(&mut *conn, schema_name.as_deref(), &current).await?;
            Ok::<_, ConnectionError>((relations, tables, current))
        })?;

    // Neighbourhood may pull tables from other schemas via qualified names.
    if let Some(focus) = focus_owned.as_deref() {
        let all_rels = relations.clone();
        // #2651: the tree hands the focus BARE while load_tables qualifies
        // cross-schema names (metrics.daily_sales) — resolve the bare focus
        // against the loaded tables first, else the neighbourhood misses and
        // filter_tables empties the whole catalog. #2702: with the schema
        // hint, a name present in several schemas resolves to the HINTED
        // schema, not the first in load order.
        let focus_key = resolve_focus(&tables, focus, focus_schema_owned.as_deref());
        let names = super::erd::neighbourhood(&all_rels, &focus_key, depth);
        let mut names = names;
        names.insert(focus_key.clone());
        // Also try bare name if focus was qualified and unused.
        if let Some((_, bare)) = focus.split_once('.') {
            if !all_rels
                .iter()
                .any(|r| r.from_table == focus || r.to_table == focus)
                && all_rels
                    .iter()
                    .any(|r| r.from_table == bare || r.to_table == bare)
            {
                names = super::erd::neighbourhood(&all_rels, bare, depth);
                names.insert(bare.to_owned());
            }
        }
        // Fetch missing tables that live outside the requested schema —
        // batched like the listing (#2047): one round-trip for the whole
        // neighbourhood instead of two per table.
        let have: HashSet<String> = tables.iter().map(|t| t.name.clone()).collect();
        let missing: Vec<String> = names
            .iter()
            .filter(|n| !have.contains(*n))
            .cloned()
            .collect();
        if !missing.is_empty() {
            // #2702: `current_schema` came from the SAME connection that
            // read the catalog above (m4) — no second current_schema()
            // checkout; the pool re-checks-out for this batch.
            let keys: Vec<(String, String)> = missing
                .iter()
                .map(|n| match n.split_once('.') {
                    Some((s, t)) => (s.to_owned(), t.to_owned()),
                    None => (current_schema.clone(), n.clone()),
                })
                .collect();
            let pool_batch = batch_pool;
            tables.extend(runtime::block_on_handed_off(async move {
                let mut checkout = pool_batch.acquire().await.map_err(pg_err)?;
                load_tables_batch(&mut *checkout, &keys, &current_schema).await
            })?);
        }
        let mut schema = ErdSchema {
            tables,
            relations,
            truncated: false,
        };
        schema.mark_foreign_keys();
        schema.annotate_relations();
        schema.filter_tables(&names);
        return Ok(schema);
    }

    let filtered = filter_relations_to_tables(&relations, &tables);
    let mut schema = ErdSchema {
        tables,
        relations: filtered,
        truncated: false,
    };
    schema.mark_foreign_keys();
    schema.annotate_relations();
    Ok(schema)
}

fn filter_relations_to_tables(relations: &[ErdRelation], tables: &[ErdTable]) -> Vec<ErdRelation> {
    let names: HashSet<&str> = tables.iter().map(|t| t.name.as_str()).collect();
    relations
        .iter()
        .filter(|r| names.contains(r.from_table.as_str()) && names.contains(r.to_table.as_str()))
        .cloned()
        .collect()
}

/// Read the table listing (and then the columns batch) on `conn` — the
/// SAME connection as the rest of the catalog read (#2702 m4), with
/// `current` pinned from it instead of each query's own `current_schema()`.
async fn load_tables<'c, C>(
    conn: &mut C,
    schema: Option<&str>,
    current: &str,
) -> ConnectionResult<Vec<ErdTable>>
where
    for<'e> &'e mut C: sqlx::Executor<'e, Database = sqlx::Postgres> + Send,
{
    // No schema → every user schema (public/shop/…); search_path alone
    // left multi-schema DBs looking empty on the connection ER tab.
    let rows = if let Some(schema) = schema {
        sqlx::query(
            "SELECT CASE WHEN ns.nspname = $2 THEN c.relname
                    ELSE ns.nspname || '.' || c.relname END AS table_name,
                    c.relname AS bare_name,
                    ns.nspname AS schema_name,
                    c.relkind::text AS relkind
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace ns ON ns.oid = c.relnamespace
             WHERE ns.nspname = $1
               AND c.relkind IN ('r', 'p', 'v', 'm')
             ORDER BY c.relkind, table_name",
        )
        .bind(schema)
        .bind(current)
        .fetch_all(&mut *conn)
        .await
    } else {
        sqlx::query(
            "SELECT CASE WHEN ns.nspname = $1 THEN c.relname
                    ELSE ns.nspname || '.' || c.relname END AS table_name,
                    c.relname AS bare_name,
                    ns.nspname AS schema_name,
                    c.relkind::text AS relkind
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace ns ON ns.oid = c.relnamespace
             WHERE ns.nspname NOT IN ('pg_catalog', 'information_schema')
               AND ns.nspname NOT LIKE 'pg_toast%'
               AND ns.nspname NOT LIKE 'pg_temp_%'
               AND c.relkind IN ('r', 'p', 'v', 'm')
             ORDER BY ns.nspname, c.relkind, c.relname",
        )
        .bind(current)
        .fetch_all(&mut *conn)
        .await
    }
    .map_err(pg_err)?;

    // One batched columns query for the whole listing — the per-table
    // round-trip cost 500 pool trips on a 500-table schema (#2047).
    // The batch answers one ErdTable per key, in key order.
    let keys: Vec<(String, String)> = rows
        .iter()
        .map(|r| {
            let schema_name: String = r.get("schema_name");
            let bare: String = r.get("bare_name");
            (schema_name, bare)
        })
        .collect();
    load_tables_batch(&mut *conn, &keys, current).await
}

/// Columns + identity for many tables in **one** round-trip (#2047):
/// `nspname = ANY($1) AND relname = ANY($2)` (the cross product is
/// harmless — rows are grouped back by their own (schema, name) and the
/// result stays aligned with `keys`).
async fn load_tables_batch<'c, C>(
    conn: &mut C,
    keys: &[(String, String)],
    current: &str,
) -> ConnectionResult<Vec<ErdTable>>
where
    for<'e> &'e mut C: sqlx::Executor<'e, Database = sqlx::Postgres> + Send,
{
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let schemas: Vec<String> = keys.iter().map(|(s, _)| s.clone()).collect();
    let bares: Vec<String> = keys.iter().map(|(_, t)| t.clone()).collect();

    #[derive(Clone)]
    struct ColRow {
        column_name: String,
        data_type: String,
        is_pk: i32,
        is_nullable: i32,
        is_unique: i32,
        column_default: Option<String>,
        is_identity: i32,
        /// #2488: the catalog fields the card and the DBML export read.
        column_comment: Option<String>,
        enum_values: Option<Vec<String>>,
        domain_base: Option<String>,
    }

    // Class-driven: pg_class is the FROM side with a LEFT JOIN on
    // pg_attribute, so every existing relation yields at least one row —
    // existence and relkind are known even for zero-column tables, and
    // keys with no class row (a sequence name from an FK, say) are absent
    // instead of being fabricated (#2047 review).
    let rows = sqlx::query(
        "SELECT CASE WHEN ns.nspname = $3 THEN c.relname
                ELSE ns.nspname || '.' || c.relname END AS table_name,
                ns.nspname AS schema_name,
                c.relname AS bare_name,
                c.relkind::text AS relkind,
                a.attname AS column_name,
                format_type(a.atttypid, a.atttypmod) AS data_type,
                CASE WHEN pk.oid IS NULL THEN 0 ELSE 1 END AS is_pk,
                CASE WHEN a.attnotnull THEN 0 ELSE 1 END AS is_nullable,
                CASE WHEN EXISTS (
                  SELECT 1 FROM pg_catalog.pg_index ui
                  WHERE ui.indrelid = c.oid AND ui.indisunique AND NOT ui.indisprimary
                    AND ui.indnatts = 1 AND ui.indkey[0] = a.attnum
                    AND ui.indpred IS NULL
                ) THEN 1 ELSE 0 END AS is_unique,
                pg_get_expr(df.adbin, df.adrelid) AS column_default,
                CASE WHEN a.attidentity <> ''
                  OR pg_get_expr(df.adbin, df.adrelid) LIKE 'nextval(%'
                  THEN 1 ELSE 0 END AS is_identity,
                col_description(c.oid, a.attnum) AS column_comment,
                obj_description(c.oid, 'pg_class') AS table_comment,
                (SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)
                   FROM pg_catalog.pg_enum e
                  WHERE e.enumtypid = CASE WHEN ty.typtype = 'd'
                    THEN ty.typbasetype ELSE ty.oid END) AS enum_values,
                CASE WHEN ty.typtype = 'd'
                  THEN format_type(ty.typbasetype, ty.typtypmod) END AS domain_base
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace ns ON ns.oid = c.relnamespace
         LEFT JOIN pg_catalog.pg_attribute a
           ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         -- The column's type, so a DOMAIN's base type and the enum labels
         -- behind it resolve (Flutter ErdCatalog.columnsSql, #2488).
         LEFT JOIN pg_catalog.pg_type ty ON ty.oid = a.atttypid
         LEFT JOIN pg_catalog.pg_constraint pk
           ON pk.conrelid = c.oid AND pk.contype = 'p' AND a.attnum = ANY (pk.conkey)
         LEFT JOIN pg_catalog.pg_attrdef df
           ON df.adrelid = c.oid AND df.adnum = a.attnum
         WHERE ns.nspname = ANY($1) AND c.relname = ANY($2)
           AND c.relkind IN ('r', 'p', 'v', 'm')
         ORDER BY ns.nspname, c.relname, a.attnum NULLS LAST",
    )
    .bind(&schemas)
    .bind(&bares)
    .bind(current)
    .fetch_all(conn)
    .await
    .map_err(pg_err)?;

    use std::collections::HashMap;

    /// One relation's rows on their way to the [`ErdTable`].
    #[derive(Default)]
    struct Grouped {
        name: String,
        is_view: bool,
        comment: Option<String>,
        cols: Vec<ColRow>,
    }

    let mut grouped: HashMap<(String, String), Grouped> = HashMap::new();
    for r in rows {
        let schema_name: String = r.get("schema_name");
        let bare: String = r.get("bare_name");
        let table_name: String = r.get("table_name");
        let relkind: String = r.get("relkind");
        let entry = grouped
            .entry((schema_name, bare))
            .or_insert_with(|| Grouped {
                name: table_name,
                is_view: relkind == "v" || relkind == "m",
                ..Default::default()
            });
        // The table comment (#1279): every row of one relation carries the
        // same text — the first seen stands.
        if entry.comment.is_none() {
            entry.comment = non_empty(r.get::<Option<String>, _>("table_comment"));
        }
        // Zero-column relations yield one row with NULL attribute fields —
        // the class entry stands, the column list stays empty.
        let Some(column_name) = r.get::<Option<String>, _>("column_name") else {
            continue;
        };
        entry.cols.push(ColRow {
            column_name,
            data_type: r.get("data_type"),
            is_pk: r.get("is_pk"),
            is_nullable: r.get("is_nullable"),
            is_unique: r.get("is_unique"),
            column_default: r.get("column_default"),
            is_identity: r.get("is_identity"),
            column_comment: non_empty(r.get("column_comment")),
            enum_values: r.get("enum_values"),
            domain_base: non_empty(r.get("domain_base")),
        });
    }

    // Keys keep their requested order; keys without a class row are
    // dropped (the old load_one_table returned None for them).
    let mut out = Vec::with_capacity(grouped.len());
    for (schema, bare) in keys {
        let Some(entry) = grouped.remove(&(schema.clone(), bare.clone())) else {
            continue;
        };
        let Grouped {
            name,
            is_view,
            comment,
            cols,
        } = entry;
        out.push(ErdTable {
            name,
            schema: Some(schema.clone()),
            columns: cols
                .into_iter()
                .map(|c| ErdColumn {
                    name: c.column_name,
                    data_type: c.data_type,
                    is_primary_key: !is_view && c.is_pk == 1,
                    is_foreign_key: false,
                    is_nullable: is_view || c.is_nullable == 1,
                    is_unique: c.is_unique == 1,
                    default_value: c.column_default,
                    is_identity: !is_view && c.is_identity == 1,
                    comment: c.column_comment,
                    // A zero-column relation's rows carry no labels; a
                    // non-enum type's subselect is NULL (#2488).
                    enum_values: c.enum_values.unwrap_or_default(),
                    domain_base: c.domain_base,
                })
                .collect(),
            is_view,
            comment,
        });
    }
    Ok(out)
}

/// The FK edges on `conn` — the SAME connection as the rest of the
/// catalog read (#2702 m4); `current` is the pinned current_schema().
async fn load_foreign_keys<'c, C>(
    conn: &mut C,
    current: &str,
) -> ConnectionResult<Vec<ErdRelation>>
where
    for<'e> &'e mut C: sqlx::Executor<'e, Database = sqlx::Postgres> + Send,
{
    let rows = sqlx::query(
        "SELECT CASE WHEN ns.nspname = $1 THEN src.relname
                ELSE ns.nspname || '.' || src.relname END AS table_name,
                sa.attname AS column_name,
                CASE WHEN rn.nspname = $1 THEN ref.relname
                ELSE rn.nspname || '.' || ref.relname END AS ref_table,
                ra.attname AS ref_column
         FROM pg_catalog.pg_constraint con
             JOIN pg_catalog.pg_class src ON src.oid = con.conrelid
             JOIN pg_catalog.pg_namespace ns ON ns.oid = src.relnamespace
             JOIN pg_catalog.pg_class ref ON ref.oid = con.confrelid
             JOIN pg_catalog.pg_namespace rn ON rn.oid = ref.relnamespace
             CROSS JOIN LATERAL unnest(con.conkey, con.confkey) AS k(src_attnum, ref_attnum)
             JOIN pg_catalog.pg_attribute sa
               ON sa.attrelid = con.conrelid AND sa.attnum = k.src_attnum
             JOIN pg_catalog.pg_attribute ra
               ON ra.attrelid = con.confrelid AND ra.attnum = k.ref_attnum
             WHERE con.contype = 'f'
               AND ns.nspname NOT IN ('pg_catalog', 'information_schema')
               AND ns.nspname NOT LIKE 'pg_toast%'
               AND rn.nspname NOT IN ('pg_catalog', 'information_schema')
               -- #2702: the ref side carried neither exclusion — an FK to
               -- another session's temp table drew a pg_temp_N.t edge.
               AND rn.nspname NOT LIKE 'pg_toast%'
               AND rn.nspname NOT LIKE 'pg_temp_%'",
    )
    .bind(current)
    .fetch_all(conn)
    .await
    .map_err(pg_err)?;

    Ok(rows
        .into_iter()
        .map(|r| ErdRelation {
            from_table: r.get("table_name"),
            from_column: r.get("column_name"),
            to_table: r.get("ref_table"),
            to_column: r.get("ref_column"),
            optional: false,
            one_to_one: false,
        })
        .collect())
}

fn pg_err(e: impl ToString) -> ConnectionError {
    ConnectionError::driver(DriverKind::Postgres, e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::postgres::{open_postgres, PostgresConnectParams, PostgresSession};

    /// #2651 — the bare-vs-qualified focus resolution: the tree selects by
    /// bare name, the catalog qualifies cross-schema names.
    #[test]
    fn bare_focus_resolves_to_the_qualified_table_name() {
        fn table(name: &str) -> ErdTable {
            ErdTable {
                name: name.into(),
                schema: None,
                columns: vec![],
                is_view: false,
                comment: None,
            }
        }
        let tables = vec![
            table("metrics.daily_sales"),
            table("public.users"),
            table("shop.orders"),
        ];
        assert_eq!(
            resolve_focus(&tables, "daily_sales", None),
            "metrics.daily_sales"
        );
        assert_eq!(resolve_focus(&tables, "users", None), "public.users");
        // A qualified focus stays; an unknown bare focus stays bare.
        assert_eq!(
            resolve_focus(&tables, "shop.orders", None),
            "shop.orders"
        );
        assert_eq!(resolve_focus(&tables, "ghost", None), "ghost");
    }

    /// #2702 — a bare name that exists in several schemas resolves to the
    /// schema hint the tree node carries, not the first in load order.
    #[test]
    fn a_bare_focus_resolves_to_the_hinted_schema() {
        fn table(name: &str) -> ErdTable {
            ErdTable {
                name: name.into(),
                schema: None,
                columns: vec![],
                is_view: false,
                comment: None,
            }
        }
        let tables = vec![
            table("metrics.orders"),
            table("shop.orders"),
            table("public.users"),
        ];
        assert_eq!(
            resolve_focus(&tables, "orders", Some("shop")),
            "shop.orders"
        );
        assert_eq!(
            resolve_focus(&tables, "orders", Some("metrics")),
            "metrics.orders"
        );
        // A hint matching nothing falls back to the first in load order.
        assert_eq!(
            resolve_focus(&tables, "orders", Some("archive")),
            "metrics.orders"
        );
    }

    /// The PG live-test harness of the object-detail tests: QUERYA_SKIP_PG
    /// skips, a failed connect ECHOes its reason.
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
                eprintln!("skip postgres erd live test: {e}");
                None
            }
        }
    }

    /// #2488: the catalog carries what the card and the DBML export read —
    /// pg_enum labels in their sort order, a domain's base type, and the
    /// table/column comments (#1279/#1280).
    #[test]
    fn live_pg_erd_enum_domain_and_comments() {
        let Some(session) = live_session() else {
            return;
        };
        session
            .with_pool(|pool| {
                let pool = pool.clone();
                runtime::block_on_handed_off(async move {
                    for stmt in [
                        "DROP TABLE IF EXISTS q2488_orders",
                        "DROP DOMAIN IF EXISTS q2488_code",
                        "DROP TYPE IF EXISTS q2488_state",
                        "CREATE TYPE q2488_state AS ENUM ('new', 'paid', 'due')",
                        "CREATE DOMAIN q2488_code AS varchar(8)",
                        "CREATE TABLE q2488_orders (
                            id integer PRIMARY KEY,
                            state q2488_state NOT NULL,
                            code q2488_code,
                            note text
                        )",
                        "COMMENT ON TABLE q2488_orders IS 'seeded orders'",
                        "COMMENT ON COLUMN q2488_orders.note IS 'free text'",
                    ] {
                        sqlx::query(stmt).execute(&pool).await.map_err(pg_err)?;
                    }
                    Ok::<(), ConnectionError>(())
                })
            })
            .expect("seed erd probe");

        let schema = session
            .with_pool(|pool| {
                let pool = pool.clone();
                runtime::block_on_handed_off(async move {
                    load_schema(&pool, None, None, None, 1)
                })
            })
            .expect("erd catalog");

        let orders = schema
            .tables
            .iter()
            .find(|t| t.name == "q2488_orders")
            .expect("seeded orders");
        assert_eq!(orders.comment.as_deref(), Some("seeded orders"));

        let state = orders
            .columns
            .iter()
            .find(|c| c.name == "state")
            .expect("state");
        assert_eq!(state.data_type, "q2488_state");
        // pg_enum labels in enumsortorder — the enum type's own order.
        assert_eq!(state.enum_values, ["new", "paid", "due"]);
        assert!(state.domain_base.is_none(), "an enum is no domain");

        let code = orders
            .columns
            .iter()
            .find(|c| c.name == "code")
            .expect("code");
        // format_type() gives only the domain name — the base type is the
        // domain's, resolved through pg_type.
        assert_eq!(code.domain_base.as_deref(), Some("character varying(8)"));
        assert!(code.enum_values.is_empty());

        let note = orders
            .columns
            .iter()
            .find(|c| c.name == "note")
            .expect("note");
        assert_eq!(note.comment.as_deref(), Some("free text"));
        assert!(orders.columns.iter().all(|c| c.name != "id" || c.comment.is_none()));

        session.with_pool(|pool| {
            let pool = pool.clone();
            runtime::block_on_handed_off(async move {
                sqlx::query("DROP TABLE IF EXISTS q2488_orders")
                    .execute(&pool)
                    .await
                    .map_err(pg_err)?;
                sqlx::query("DROP DOMAIN IF EXISTS q2488_code")
                    .execute(&pool)
                    .await
                    .map_err(pg_err)?;
                sqlx::query("DROP TYPE IF EXISTS q2488_state")
                    .execute(&pool)
                    .await
                    .map_err(pg_err)?;
                Ok::<(), ConnectionError>(())
            })
        })
        .expect("clean erd probe");
    }
}
