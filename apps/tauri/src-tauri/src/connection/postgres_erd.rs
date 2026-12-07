//! PostgreSQL ER catalog — mirrors Flutter `ErdCatalog` pg_catalog queries.

use super::erd::{ErdColumn, ErdRelation, ErdSchema, ErdTable};
use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::runtime;
use sqlx::{PgPool, Row};
use std::collections::HashSet;

/// Load tables of `schema`, or **all user schemas** when `schema` is `None`.
///
/// When `focus` is set, only the neighbourhood within `depth` FK hops is kept.
/// Focus may be `table` or `schema.table`.
pub fn load_schema(
    pool: &PgPool,
    schema: Option<&str>,
    focus: Option<&str>,
    depth: usize,
) -> ConnectionResult<ErdSchema> {
    let schema_name = schema.map(str::to_owned);
    let relations = load_foreign_keys(pool)?;
    let mut tables = load_tables(pool, schema_name.as_deref())?;

    // Neighbourhood may pull tables from other schemas via qualified names.
    if let Some(focus) = focus {
        let all_rels = relations.clone();
        let names = super::erd::neighbourhood(&all_rels, focus, depth);
        let mut names = names;
        names.insert(focus.to_owned());
        // Also try bare name if focus was qualified and unused.
        if let Some((_, bare)) = focus.split_once('.') {
            if !all_rels.iter().any(|r| r.from_table == focus || r.to_table == focus)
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
            let current: String = runtime::block_on(async {
                sqlx::query_scalar("SELECT current_schema()")
                    .fetch_one(pool)
                    .await
                    .map_err(pg_err)
            })?;
            let keys: Vec<(String, String)> = missing
                .iter()
                .map(|n| match n.split_once('.') {
                    Some((s, t)) => (s.to_owned(), t.to_owned()),
                    None => (current.clone(), n.clone()),
                })
                .collect();
            tables.extend(runtime::block_on(load_tables_batch(pool, &keys))?);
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

fn filter_relations_to_tables(
    relations: &[ErdRelation],
    tables: &[ErdTable],
) -> Vec<ErdRelation> {
    let names: HashSet<&str> = tables.iter().map(|t| t.name.as_str()).collect();
    relations
        .iter()
        .filter(|r| names.contains(r.from_table.as_str()) && names.contains(r.to_table.as_str()))
        .cloned()
        .collect()
}

fn load_tables(pool: &PgPool, schema: Option<&str>) -> ConnectionResult<Vec<ErdTable>> {
    runtime::block_on(async {
        // No schema → every user schema (public/shop/…); search_path alone
        // left multi-schema DBs looking empty on the connection ER tab.
        let rows = if let Some(schema) = schema {
            sqlx::query(
                "SELECT CASE WHEN ns.nspname = current_schema() THEN c.relname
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
            .fetch_all(pool)
            .await
        } else {
            sqlx::query(
                "SELECT CASE WHEN ns.nspname = current_schema() THEN c.relname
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
            .fetch_all(pool)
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
        load_tables_batch(pool, &keys).await
    })
}

/// Columns + identity for many tables in **one** round-trip (#2047):
/// `nspname = ANY($1) AND relname = ANY($2)` (the cross product is
/// harmless — rows are grouped back by their own (schema, name) and the
/// result stays aligned with `keys`).
async fn load_tables_batch(
    pool: &PgPool,
    keys: &[(String, String)],
) -> ConnectionResult<Vec<ErdTable>> {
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
    }

    let rows = sqlx::query(
        "SELECT CASE WHEN ns.nspname = current_schema() THEN c.relname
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
                  THEN 1 ELSE 0 END AS is_identity
         FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_namespace ns ON ns.oid = c.relnamespace
         LEFT JOIN pg_catalog.pg_constraint pk
           ON pk.conrelid = c.oid AND pk.contype = 'p' AND a.attnum = ANY (pk.conkey)
         LEFT JOIN pg_catalog.pg_attrdef df
           ON df.adrelid = c.oid AND df.adnum = a.attnum
         WHERE ns.nspname = ANY($1) AND c.relname = ANY($2)
           AND c.relkind IN ('r', 'p', 'v', 'm')
           AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY ns.nspname, c.relname, a.attnum",
    )
    .bind(&schemas)
    .bind(&bares)
    .fetch_all(pool)
    .await
    .map_err(pg_err)?;

    use std::collections::HashMap;
    let mut grouped: HashMap<(String, String), (String, bool, Vec<ColRow>)> =
        HashMap::new();
    for r in rows {
        let schema_name: String = r.get("schema_name");
        let bare: String = r.get("bare_name");
        let table_name: String = r.get("table_name");
        let relkind: String = r.get("relkind");
        let entry = grouped
            .entry((schema_name, bare))
            .or_insert_with(|| (table_name, relkind == "v" || relkind == "m", Vec::new()));
        entry.2.push(ColRow {
            column_name: r.get("column_name"),
            data_type: r.get("data_type"),
            is_pk: r.get("is_pk"),
            is_nullable: r.get("is_nullable"),
            is_unique: r.get("is_unique"),
            column_default: r.get("column_default"),
            is_identity: r.get("is_identity"),
        });
    }

    let mut out: Vec<Option<ErdTable>> = vec![None; keys.len()];
    let mut columnless: Vec<usize> = Vec::new();
    for (idx, (schema, bare)) in keys.iter().enumerate() {
        let Some((name, is_view, cols)) =
            grouped.remove(&(schema.clone(), bare.clone()))
        else {
            columnless.push(idx);
            continue;
        };
        out[idx] = Some(ErdTable {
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
                })
                .collect(),
            is_view,
        });
    }

    // Column-less tables produce no rows — qualify their fallback name the
    // same way the class listing does (bare under current_schema). One
    // scalar only when such tables exist.
    if !columnless.is_empty() {
        let current_schema: String = sqlx::query_scalar("SELECT current_schema()")
            .fetch_one(pool)
            .await
            .map_err(pg_err)?;
        for idx in columnless {
            let (schema, bare) = &keys[idx];
            let name = if schema == &current_schema {
                bare.clone()
            } else {
                format!("{schema}.{bare}")
            };
            out[idx] = Some(ErdTable {
                name,
                schema: Some(schema.clone()),
                columns: Vec::new(),
                is_view: false,
            });
        }
    }

    Ok(out.into_iter().flatten().collect())
}

fn load_foreign_keys(pool: &PgPool) -> ConnectionResult<Vec<ErdRelation>> {
    runtime::block_on(async {
        let rows = sqlx::query(
            "SELECT CASE WHEN ns.nspname = current_schema() THEN src.relname
                    ELSE ns.nspname || '.' || src.relname END AS table_name,
                    sa.attname AS column_name,
                    CASE WHEN rn.nspname = current_schema() THEN ref.relname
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
               AND rn.nspname NOT IN ('pg_catalog', 'information_schema')",
        )
        .fetch_all(pool)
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
    })
}

fn pg_err(e: impl ToString) -> ConnectionError {
    ConnectionError::driver(DriverKind::Postgres, e.to_string())
}
