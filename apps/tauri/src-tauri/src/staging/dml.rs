//! Generate parameterized-looking DML from a [`StagingBuffer`]
//! (Flutter `TableMutationEngine.generatePlan` parity).
//!
//! Literals are inlined with dialect-aware escaping (same as Flutter today);
//! apply-in-transaction is #1889.

use super::buffer::{StagingBuffer, NULL_SENTINEL};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// Target SQL dialect for quoting / literals / transaction wrappers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SqlDialect {
    Postgres,
    Mysql,
    Sqlite,
}

/// Kind of generated statement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MutationType {
    Insert,
    Update,
    Delete,
}

/// One DML statement in a mutation plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableMutationStatement {
    pub mutation_type: MutationType,
    pub sql: String,
    pub description: String,
}

/// Full plan of statements for applying staged edits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableMutationPlan {
    pub dialect: SqlDialect,
    pub table_name: String,
    pub schema: Option<String>,
    pub statements: Vec<TableMutationStatement>,
    pub has_primary_key: bool,
}

impl TableMutationPlan {
    pub fn is_empty(&self) -> bool {
        self.statements.is_empty()
    }

    pub fn statement_count(&self) -> usize {
        self.statements.len()
    }

    /// Atomic transaction script (BEGIN…COMMIT) matching Flutter.
    pub fn to_transaction_sql(&self) -> String {
        if self.is_empty() {
            return String::new();
        }
        let mut out = String::new();
        match self.dialect {
            SqlDialect::Postgres => out.push_str("BEGIN;\n"),
            SqlDialect::Mysql => out.push_str("START TRANSACTION;\n"),
            SqlDialect::Sqlite => out.push_str("BEGIN TRANSACTION;\n"),
        }
        for stmt in &self.statements {
            out.push_str(&stmt.sql);
            out.push_str(";\n");
        }
        out.push_str("COMMIT;\n");
        out
    }
}

/// Optional per-column hints for INSERT omission / typing.
#[derive(Debug, Clone, Default)]
pub struct StagingColumnMeta {
    pub data_type: String,
    pub is_nullable: bool,
    pub omit_on_insert: bool,
    pub has_server_default: bool,
}

/// Inputs for [`generate_plan`] (mirrors Flutter `generatePlan` args).
#[derive(Debug, Clone)]
pub struct GeneratePlanInput<'a> {
    pub dialect: SqlDialect,
    pub table_name: &'a str,
    pub schema: Option<&'a str>,
    pub columns: &'a [String],
    pub primary_keys: &'a [String],
    pub original_rows: &'a [Vec<String>],
    pub modified_cells: &'a BTreeMap<usize, BTreeMap<usize, String>>,
    pub inserted_rows: &'a [Vec<String>],
    pub deleted_row_indices: &'a BTreeSet<usize>,
    pub column_data_types: Option<&'a BTreeMap<String, String>>,
    pub column_meta: Option<&'a BTreeMap<String, StagingColumnMeta>>,
}

impl StagingBuffer {
    /// Build a mutation plan for the current staged changes.
    pub fn generate_mutation_plan(
        &self,
        dialect: SqlDialect,
        table_name: &str,
        schema: Option<&str>,
        column_data_types: Option<&BTreeMap<String, String>>,
        column_meta: Option<&BTreeMap<String, StagingColumnMeta>>,
    ) -> TableMutationPlan {
        generate_plan(GeneratePlanInput {
            dialect,
            table_name,
            schema,
            columns: self.columns(),
            primary_keys: self.primary_keys(),
            original_rows: self.original_rows(),
            modified_cells: self.modified_cells(),
            inserted_rows: self.inserted_rows(),
            deleted_row_indices: self.deleted_row_indices(),
            column_data_types,
            column_meta,
        })
    }
}

pub fn generate_plan(input: GeneratePlanInput<'_>) -> TableMutationPlan {
    let table_ref = quote_qualified_table(input.table_name, input.schema, input.dialect);
    // #2280: identifiers, normalized keys, types and meta resolve once.
    let ctx = PlanContext::new(&input);
    let mut statements = Vec::new();

    // 1. UPDATE
    for (&row_index, mods) in input.modified_cells {
        if input.deleted_row_indices.contains(&row_index) {
            continue;
        }
        if row_index >= input.original_rows.len() {
            continue;
        }
        let orig_row = &input.original_rows[row_index];
        let mut set_clauses = Vec::new();
        for (&col_index, staged_val) in mods {
            if col_index >= input.columns.len() {
                continue;
            }
            let quoted_col = ctx.quoted(col_index);
            // #2724 #5: the classification was resolved once per plan.
            let literal = format_literal(staged_val, input.dialect, ctx.kind_of(col_index));
            set_clauses.push(format!("{quoted_col} = {literal}"));
        }
        if set_clauses.is_empty() {
            continue;
        }
        let where_clause = build_where_clause(&ctx, orig_row);
        statements.push(TableMutationStatement {
            mutation_type: MutationType::Update,
            sql: format!(
                "UPDATE {table_ref} SET {} WHERE {where_clause}",
                set_clauses.join(", ")
            ),
            description: format!("Update row {}", row_index + 1),
        });
    }

    // 2. INSERT
    for (i, row) in input.inserted_rows.iter().enumerate() {
        let mut col_names = Vec::new();
        let mut values = Vec::new();
        for (c, _col_name) in input.columns.iter().enumerate() {
            let meta = ctx.meta_of(c);
            if meta.is_some_and(|m| m.omit_on_insert) {
                continue;
            }
            let cell_val = row.get(c).map(String::as_str).unwrap_or_else(|| {
                if meta.is_none() {
                    "NULL"
                } else {
                    ""
                }
            });
            if let Some(m) = meta {
                if is_blank_insert_cell(cell_val) && (m.has_server_default || m.is_nullable) {
                    continue;
                }
            }
            col_names.push(ctx.quoted(c).to_owned());
            // #2724 #5: type-map-or-meta cascade, precomputed per plan.
            values.push(format_literal(cell_val, input.dialect, ctx.insert_kind_of(c)));
        }
        let sql = if col_names.is_empty() {
            match input.dialect {
                SqlDialect::Mysql => format!("INSERT INTO {table_ref} () VALUES ()"),
                _ => format!("INSERT INTO {table_ref} DEFAULT VALUES"),
            }
        } else {
            format!(
                "INSERT INTO {table_ref} ({}) VALUES ({})",
                col_names.join(", "),
                values.join(", ")
            )
        };
        statements.push(TableMutationStatement {
            mutation_type: MutationType::Insert,
            sql,
            description: format!("Insert new row {}", i + 1),
        });
    }

    // 3. DELETE
    for &row_index in input.deleted_row_indices {
        if row_index >= input.original_rows.len() {
            continue;
        }
        let orig_row = &input.original_rows[row_index];
        let where_clause = build_where_clause(&ctx, orig_row);
        statements.push(TableMutationStatement {
            mutation_type: MutationType::Delete,
            sql: format!("DELETE FROM {table_ref} WHERE {where_clause}"),
            description: format!("Delete row {}", row_index + 1),
        });
    }

    TableMutationPlan {
        dialect: input.dialect,
        table_name: input.table_name.to_string(),
        schema: input.schema.map(str::to_string),
        statements,
        has_primary_key: has_matching_primary_key(&ctx),
    }
}

/// Column names the plan's literals depend on but whose declared type is
/// missing or empty: modified cells (UPDATE SET), every column when rows are
/// inserted, and the WHERE columns — primary keys, or all of them when no PK
/// matches (mirroring `build_where_clause`'s fallback). The apply boundary
/// gates on this list; a typeless column the plan never touches cannot
/// degrade literals (#2187 review).
pub fn untyped_plan_columns(input: &GeneratePlanInput<'_>) -> Vec<String> {
    let mut needed: BTreeSet<usize> = BTreeSet::new();
    for mods in input.modified_cells.values() {
        needed.extend(mods.keys().copied());
    }
    if !input.inserted_rows.is_empty() {
        needed.extend(0..input.columns.len());
    }
    let pk_positions: Vec<usize> = input
        .primary_keys
        .iter()
        .filter_map(|pk| {
            input.columns.iter().position(|c| c == pk).or_else(|| {
                let norm = normalize_identifier(pk);
                input
                    .columns
                    .iter()
                    .position(|c| normalize_identifier(c) == norm)
            })
        })
        .collect();
    if pk_positions.is_empty() {
        needed.extend(0..input.columns.len());
    } else {
        needed.extend(pk_positions);
    }
    input
        .columns
        .iter()
        .enumerate()
        .filter(|(i, _)| needed.contains(i))
        .map(|(_, col)| col.clone())
        .filter(|col| {
            !matches!(
                lookup_data_type(input.column_data_types, col),
                Some(dt) if !dt.trim().is_empty()
            )
        })
        .collect()
}

pub fn quote_identifier(identifier: &str, dialect: SqlDialect) -> String {
    match dialect {
        SqlDialect::Mysql => format!("`{}`", identifier.replace('`', "``")),
        SqlDialect::Postgres | SqlDialect::Sqlite => {
            format!("\"{}\"", identifier.replace('"', "\"\""))
        }
    }
}

pub fn quote_qualified_table(table: &str, schema: Option<&str>, dialect: SqlDialect) -> String {
    let quoted_table = quote_identifier(table, dialect);
    match (schema, dialect) {
        (Some(s), d) if !s.is_empty() && !matches!(d, SqlDialect::Sqlite) => {
            format!("{}.{}", quote_identifier(s, dialect), quoted_table)
        }
        _ => quoted_table,
    }
}

pub fn unquote_identifier(identifier: &str) -> String {
    let s = identifier.trim();
    if s.len() >= 2 {
        let b = s.as_bytes();
        let (open, close) = match b[0] {
            b'"' => (b'"', b'"'),
            b'`' => (b'`', b'`'),
            b'[' => (b'[', b']'),
            _ => return s.to_string(),
        };
        if b[0] == open && b[s.len() - 1] == close {
            return s[1..s.len() - 1].to_string();
        }
    }
    s.to_string()
}

fn normalize_identifier(identifier: &str) -> String {
    unquote_identifier(identifier).to_ascii_lowercase()
}

/// Per-plan caches (#2280): identifiers, normalized keys, data types and
/// column meta resolve ONCE per plan instead of per cell/row — a 50-column
/// table with hundreds of staged edits used to re-normalize the schema tens
/// of thousands of times per apply.
struct PlanContext<'a> {
    dialect: SqlDialect,
    columns: &'a [String],
    primary_keys: &'a [String],
    /// Quoted form per column index — stable across rows.
    quoted: Vec<String>,
    /// Lowercase unquoted key per column index.
    norm: Vec<String>,
    /// Normalized PK names for WHERE matching.
    pk_norm: Vec<String>,
    /// Resolved meta per column index — the exact→unquoted→normalized
    /// cascade of `lookup_column_meta`, resolved once per plan (#2280).
    metas_of: Vec<Option<&'a StagingColumnMeta>>,
    /// #2724 #5: per-column [`ColumnKind`], classified from the column's
    /// data type once per plan (the UPDATE and WHERE-fallback paths read
    /// `column_data_types` only — the normalized-key lookup cascade).
    kinds: Vec<Option<ColumnKind>>,
    /// The INSERT path's cascade: the column's type OR the meta's data
    /// type.
    insert_kinds: Vec<Option<ColumnKind>>,
    /// Per PRIMARY KEY entry: (column index, kind, is_text) — the WHERE's
    /// PK branch cascade (`type_of(idx)` or the PK name's type), resolved
    /// once per plan. `None` = the PK matches no column.
    pk_where: Vec<Option<(usize, Option<ColumnKind>, bool)>>,
    /// Per column: `is_text_type` on the column's own type — the WHERE
    /// fallback branch's NULL-vs-quoted decision (a `char[]` is BOTH
    /// array- and text-classified, so this is not `kinds`-derived).
    where_text: Vec<bool>,
}

impl<'a> PlanContext<'a> {
    fn new(input: &GeneratePlanInput<'a>) -> Self {
        let quoted = input
            .columns
            .iter()
            .map(|c| quote_identifier(&unquote_identifier(c), input.dialect))
            .collect();
        // The closures below capture these before the struct literal, so
        // the item types are pinned here rather than inferred from it.
        let norm: Vec<String> = input
            .columns
            .iter()
            .map(|c| normalize_identifier(c))
            .collect();
        let pk_norm: Vec<String> = input
            .primary_keys
            .iter()
            .map(|pk| normalize_identifier(pk))
            .collect();
        let types: Vec<(String, &'a str)> = input
            .column_data_types
            .map(|m| {
                m.iter()
                    .map(|(k, v)| (normalize_identifier(k), v.as_str()))
                    .collect()
            })
            .unwrap_or_default();
        // The exact→unquoted→normalized cascade of the old
        // lookup_column_meta, resolved per column index once (#2280): a
        // case-variant meta key still resolves to the exact match first.
        let metas_of: Vec<Option<&'a StagingColumnMeta>> = input
            .columns
            .iter()
            .map(|col| {
                input.column_meta.and_then(|m| {
                    if let Some(v) = m.get(col.as_str()) {
                        return Some(v);
                    }
                    let unquoted = unquote_identifier(col);
                    if let Some(v) = m.get(unquoted.as_str()) {
                        return Some(v);
                    }
                    let norm = normalize_identifier(col);
                    m.iter()
                        .find(|(k, _)| normalize_identifier(k) == norm)
                        .map(|(_, v)| v)
                })
            })
            .collect();
        // #2724 #5: the `is_*_type` chain runs ONCE per column, not once
        // per cell — the same cascades the call sites implemented inline.
        let type_at = |i: usize| -> Option<&'a str> {
            let key = norm.get(i)?;
            types.iter().find(|(k, _)| k == key).map(|(_, v)| *v)
        };
        let type_of_name = |col: &str| -> Option<&'a str> {
            let key = normalize_identifier(col);
            types.iter().find(|(k, _)| k == &key).map(|(_, v)| *v)
        };
        let kinds: Vec<Option<ColumnKind>> = (0..input.columns.len())
            .map(|i| type_at(i).and_then(classify_type))
            .collect();
        let insert_kinds: Vec<Option<ColumnKind>> = (0..input.columns.len())
            .map(|i| {
                type_at(i)
                    .or_else(|| metas_of[i].map(|m| m.data_type.as_str()))
                    .and_then(classify_type)
            })
            .collect();
        let pk_where = input
            .primary_keys
            .iter()
            .enumerate()
            .map(|(i, pk)| {
                let col_idx = input
                    .columns
                    .iter()
                    .position(|c| c == pk)
                    .or_else(|| norm.iter().position(|c| c == &pk_norm[i]))?;
                let col_type = type_at(col_idx).or_else(|| type_of_name(pk));
                Some((
                    col_idx,
                    col_type.and_then(classify_type),
                    col_type.is_some_and(is_text_type),
                ))
            })
            .collect();
        let where_text = (0..input.columns.len())
            .map(|i| type_at(i).is_some_and(is_text_type))
            .collect();
        Self {
            dialect: input.dialect,
            columns: input.columns,
            primary_keys: input.primary_keys,
            quoted,
            norm,
            pk_norm,
            metas_of,
            kinds,
            insert_kinds,
            pk_where,
            where_text,
        }
    }

    /// #2724 #5: the precomputed classification of the column at `idx`.
    fn kind_of(&self, idx: usize) -> Option<ColumnKind> {
        self.kinds.get(idx).copied().flatten()
    }

    /// The INSERT path's classification — the type-map entry or the
    /// resolved meta's data type, once per plan (#2724 #5).
    fn insert_kind_of(&self, idx: usize) -> Option<ColumnKind> {
        self.insert_kinds.get(idx).copied().flatten()
    }

    fn quoted(&self, idx: usize) -> &str {
        &self.quoted[idx]
    }

    fn meta_of(&self, idx: usize) -> Option<&'a StagingColumnMeta> {
        self.metas_of.get(idx).copied().flatten()
    }
}

/// #2724 #5: the per-column type classification — resolved ONCE per plan
/// ([`PlanContext`], #2280's resolve-once pattern) instead of re-running
/// the `is_*_type` lowercase+substring chain per cell. The variants mirror
/// the old chain's order; `Other` is the known-non-numeric residue
/// (point, interval, …).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColumnKind {
    Array,
    Binary,
    Text,
    Bool,
    Numeric,
    Other,
}

/// The old `is_*_type` cascade of [`format_literal`], as one classification.
/// An empty/absent type string is the UNTYPED path — `None`.
fn classify_type(dt: &str) -> Option<ColumnKind> {
    if dt.is_empty() {
        return None;
    }
    Some(
        if is_array_type(dt) {
            ColumnKind::Array
        } else if is_binary_type(dt) {
            ColumnKind::Binary
        } else if is_text_type(dt) {
            ColumnKind::Text
        } else if is_bool_type(dt) {
            ColumnKind::Bool
        } else if is_numeric_type(dt) {
            ColumnKind::Numeric
        } else {
            ColumnKind::Other
        },
    )
}

pub fn format_literal(value: &str, dialect: SqlDialect, kind: Option<ColumnKind>) -> String {
    if value == NULL_SENTINEL {
        return "NULL".into();
    }
    let trimmed = value.trim();

    if let Some(kind) = kind {
        match kind {
            ColumnKind::Array => {
                if trimmed.eq_ignore_ascii_case("null") {
                    return "NULL".into();
                }
                return format_string_literal(value, dialect);
            }
            ColumnKind::Binary => {
                if trimmed.eq_ignore_ascii_case("null") {
                    return "NULL".into();
                }
                let mut hex = trimmed.to_string();
                if hex.starts_with("\\x")
                    || hex.starts_with("\\X")
                    || hex.starts_with("0x")
                    || hex.starts_with("0X")
                {
                    hex = hex[2..].to_string();
                } else if (hex.starts_with("x'") || hex.starts_with("X'")) && hex.ends_with('\'') {
                    hex = hex[2..hex.len() - 1].to_string();
                }
                let clean: String = hex.chars().filter(|c| c.is_ascii_hexdigit()).collect();
                return match dialect {
                    SqlDialect::Postgres => format!("'\\x{clean}'::bytea"),
                    SqlDialect::Mysql | SqlDialect::Sqlite => format!("X'{clean}'"),
                };
            }
            ColumnKind::Text => return format_string_literal(value, dialect),
            ColumnKind::Bool => {
                if trimmed.eq_ignore_ascii_case("null") {
                    return "NULL".into();
                }
                let lower = trimmed.to_ascii_lowercase();
                if lower == "true" || trimmed == "1" {
                    return if matches!(dialect, SqlDialect::Sqlite) {
                        "1".into()
                    } else {
                        "TRUE".into()
                    };
                }
                if lower == "false" || trimmed == "0" {
                    return if matches!(dialect, SqlDialect::Sqlite) {
                        "0".into()
                    } else {
                        "FALSE".into()
                    };
                }
            }
            ColumnKind::Numeric => {
                if trimmed.eq_ignore_ascii_case("null") {
                    return "NULL".into();
                }
                if is_plain_number(trimmed) {
                    return trimmed.to_string();
                }
            }
            ColumnKind::Other => {}
        }
        // Known non-numeric type (point, interval, a stray "1.5" in a bool
        // column): the column decides — plain numbers get quoted here
        // instead of falling through to the untyped bare inlining (#2025).
        if is_plain_number(trimmed) {
            return format_string_literal(value, dialect);
        }
    }

    if value == "NULL" || value == "null" {
        return "NULL".into();
    }
    if trimmed.len() > 1 && trimmed.starts_with('0') && trimmed.chars().all(|c| c.is_ascii_digit())
    {
        return format_string_literal(value, dialect);
    }
    if is_plain_number(trimmed) {
        return trimmed.to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "true" {
        return if matches!(dialect, SqlDialect::Sqlite) {
            "1".into()
        } else {
            "TRUE".into()
        };
    }
    if lower == "false" {
        return if matches!(dialect, SqlDialect::Sqlite) {
            "0".into()
        } else {
            "FALSE".into()
        };
    }
    format_string_literal(value, dialect)
}

fn format_string_literal(value: &str, dialect: SqlDialect) -> String {
    // Single pass (#2280): the two-pass replace cloned the value and
    // scanned it twice per literal; quotes and backslashes escape
    // independently, so one walk with a worst-case-doubled capacity is
    // byte-identical.
    let mysql = matches!(dialect, SqlDialect::Mysql);
    let mut out = String::with_capacity(value.len() * 2 + 2);
    out.push('\'');
    for ch in value.chars() {
        match ch {
            '\'' => out.push_str("''"),
            '\\' if mysql => out.push_str("\\\\"),
            _ => out.push(ch),
        }
    }
    out.push('\'');
    out
}

fn is_plain_number(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let mut chars = s.chars().peekable();
    if chars.peek() == Some(&'-') {
        chars.next();
    }
    let mut saw_digit = false;
    let mut saw_dot = false;
    for c in chars {
        if c.is_ascii_digit() {
            saw_digit = true;
        } else if c == '.' && !saw_dot {
            saw_dot = true;
        } else {
            return false;
        }
    }
    saw_digit
}

fn is_text_type(dt: &str) -> bool {
    let lower = dt.to_ascii_lowercase();
    [
        "char", "text", "varchar", "string", "uuid", "json", "xml", "clob", "enum", "citext",
        "name", "bpchar",
    ]
    .iter()
    .any(|k| lower.contains(k))
}

fn is_bool_type(dt: &str) -> bool {
    let lower = dt.to_ascii_lowercase();
    lower == "bool" || lower == "boolean" || lower.starts_with("tinyint(1)")
}

fn is_numeric_type(dt: &str) -> bool {
    let lower = dt.to_ascii_lowercase();
    // Base name with params / array suffix stripped: `numeric(10,2)` →
    // `numeric`, `int4[]` → `int4`.
    let base = lower.split(['(', '[']).next().unwrap_or("").trim();
    // Whole-word family match, not loose `contains`: `point` and `interval`
    // contain "int" yet are not numeric, so `1.5` must not inline bare into
    // them (#2025).
    const EXACT_NUMERIC: [&str; 12] = [
        "integer",
        "double",
        "double precision",
        "decimal",
        "numeric",
        "real",
        "number",
        "tinyint",
        "smallint",
        "bigint",
        "mediumint",
        "money",
    ];
    if EXACT_NUMERIC.contains(&base) {
        return true;
    }
    // Digit-suffixed families: int, int2/4/8, float4/8, serial2/4/8.
    for prefix in ["int", "float", "serial"] {
        if let Some(rest) = base.strip_prefix(prefix) {
            if rest.is_empty() || rest.chars().all(|c| c.is_ascii_digit()) {
                return true;
            }
        }
    }
    // Prefixed serials: bigserial, smallserial.
    base.ends_with("serial")
}

fn is_binary_type(dt: &str) -> bool {
    let lower = dt.to_ascii_lowercase();
    lower.contains("blob")
        || lower.contains("bytea")
        || lower.contains("binary")
        || lower.contains("varbinary")
        || lower == "raw"
        || lower == "image"
        || lower.starts_with("bit")
}

fn is_array_type(dt: &str) -> bool {
    let lower = dt.to_ascii_lowercase();
    lower.contains("[]") || lower == "array" || (lower.starts_with('_') && !lower.contains(' '))
}

fn is_blank_insert_cell(value: &str) -> bool {
    value == NULL_SENTINEL || value.trim().is_empty()
}

pub(super) fn lookup_data_type(
    types: Option<&BTreeMap<String, String>>,
    col_name: &str,
) -> Option<String> {
    let types = types?;
    if let Some(v) = types.get(col_name) {
        return Some(v.clone());
    }
    let unquoted = unquote_identifier(col_name);
    if let Some(v) = types.get(&unquoted) {
        return Some(v.clone());
    }
    let norm = normalize_identifier(col_name);
    types
        .iter()
        .find(|(k, _)| normalize_identifier(k) == norm)
        .map(|(_, v)| v.clone())
}

fn has_matching_primary_key(ctx: &PlanContext<'_>) -> bool {
    if ctx.primary_keys.is_empty() {
        return false;
    }
    ctx.primary_keys.iter().enumerate().all(|(i, pk)| {
        ctx.columns.iter().any(|c| c == pk) || ctx.norm.iter().any(|c| c == &ctx.pk_norm[i])
    })
}

fn build_where_clause(ctx: &PlanContext<'_>, row: &[String]) -> String {
    let mut clauses = Vec::new();

    if !ctx.primary_keys.is_empty() {
        // #2724 #5: the PK column resolution and its type classification
        // were resolved once per plan (`pk_where`).
        for (pk_idx, _pk) in ctx.primary_keys.iter().enumerate() {
            let Some((col_idx, kind, is_text)) = ctx.pk_where.get(pk_idx).copied().flatten()
            else {
                continue;
            };
            if col_idx >= row.len() {
                continue;
            }
            let val = &row[col_idx];
            if val == NULL_SENTINEL || (!is_text && (val == "NULL" || val == "null")) {
                clauses.push(format!("{} IS NULL", ctx.quoted(col_idx)));
            } else {
                clauses.push(format!(
                    "{} = {}",
                    ctx.quoted(col_idx),
                    format_literal(val, ctx.dialect, kind)
                ));
            }
        }
    }

    if clauses.is_empty() {
        for c in 0..ctx.columns.len() {
            let val = row.get(c).map(String::as_str).unwrap_or(NULL_SENTINEL);
            let is_text = ctx.where_text.get(c).copied().unwrap_or(false);
            if val == NULL_SENTINEL || (!is_text && (val == "NULL" || val == "null")) {
                clauses.push(format!("{} IS NULL", ctx.quoted(c)));
            } else {
                clauses.push(format!(
                    "{} = {}",
                    ctx.quoted(c),
                    format_literal(val, ctx.dialect, ctx.kind_of(c))
                ));
            }
        }
    }

    clauses.join(" AND ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn columns() -> Vec<String> {
        vec![
            "id".into(),
            "username".into(),
            "age".into(),
            "active".into(),
        ]
    }

    fn original_rows() -> Vec<Vec<String>> {
        vec![
            vec!["1".into(), "alice".into(), "30".into(), "true".into()],
            vec!["2".into(), "bob".into(), "25".into(), "false".into()],
        ]
    }

    #[test]
    fn snapshot_postgres_update_with_pk() {
        let mut mods = BTreeMap::new();
        let mut row0 = BTreeMap::new();
        row0.insert(1, "alice_updated".into());
        row0.insert(2, "31".into());
        mods.insert(0, row0);
        let deleted = BTreeSet::new();
        let cols = columns();
        let rows = original_rows();
        let pks = vec!["id".into()];
        let plan = generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Postgres,
            table_name: "users",
            schema: Some("public"),
            columns: &cols,
            primary_keys: &pks,
            original_rows: &rows,
            modified_cells: &mods,
            inserted_rows: &[],
            deleted_row_indices: &deleted,
            column_data_types: None,
            column_meta: None,
        });
        assert_eq!(plan.statement_count(), 1);
        assert_eq!(plan.statements[0].mutation_type, MutationType::Update);
        assert_eq!(
            plan.statements[0].sql,
            r#"UPDATE "public"."users" SET "username" = 'alice_updated', "age" = 31 WHERE "id" = 1"#
        );
        let tx = plan.to_transaction_sql();
        assert!(tx.starts_with("BEGIN;\n"));
        assert!(tx.ends_with("COMMIT;\n"));
    }

    #[test]
    fn snapshot_sqlite_rowid_update_and_delete() {
        let cols = vec!["rowid".into(), "body".into()];
        let rows = vec![
            vec!["7".into(), "dup".into()],
            vec!["8".into(), "dup".into()],
        ];
        let mut mods = BTreeMap::new();
        let mut row0 = BTreeMap::new();
        row0.insert(1, "edited".into());
        mods.insert(0, row0);
        let mut deleted = BTreeSet::new();
        deleted.insert(1);
        let pks = vec!["rowid".into()];
        let plan = generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Sqlite,
            table_name: "notes",
            schema: None,
            columns: &cols,
            primary_keys: &pks,
            original_rows: &rows,
            modified_cells: &mods,
            inserted_rows: &[],
            deleted_row_indices: &deleted,
            column_data_types: None,
            column_meta: None,
        });
        assert_eq!(plan.statement_count(), 2);
        assert_eq!(
            plan.statements[0].sql,
            r#"UPDATE "notes" SET "body" = 'edited' WHERE "rowid" = 7"#
        );
        assert_eq!(
            plan.statements[1].sql,
            r#"DELETE FROM "notes" WHERE "rowid" = 8"#
        );
    }

    #[test]
    fn snapshot_mysql_update_backticks() {
        let cols = columns();
        let rows = original_rows();
        let mut mods = BTreeMap::new();
        let mut row1 = BTreeMap::new();
        row1.insert(3, "true".into());
        mods.insert(1, row1);
        let deleted = BTreeSet::new();
        let pks = vec!["id".into()];
        let plan = generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Mysql,
            table_name: "users",
            schema: Some("mydb"),
            columns: &cols,
            primary_keys: &pks,
            original_rows: &rows,
            modified_cells: &mods,
            inserted_rows: &[],
            deleted_row_indices: &deleted,
            column_data_types: None,
            column_meta: None,
        });
        assert_eq!(
            plan.statements[0].sql,
            "UPDATE `mydb`.`users` SET `active` = TRUE WHERE `id` = 2"
        );
        assert!(plan
            .to_transaction_sql()
            .starts_with("START TRANSACTION;\n"));
    }

    #[test]
    fn snapshot_sqlite_insert_null_and_bool() {
        let cols = columns();
        let rows = original_rows();
        let inserted = vec![vec![
            "3".into(),
            "charlie".into(),
            "NULL".into(),
            "false".into(),
        ]];
        let mods = BTreeMap::new();
        let deleted = BTreeSet::new();
        let pks = vec!["id".into()];
        let plan = generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Sqlite,
            table_name: "users",
            schema: None,
            columns: &cols,
            primary_keys: &pks,
            original_rows: &rows,
            modified_cells: &mods,
            inserted_rows: &inserted,
            deleted_row_indices: &deleted,
            column_data_types: None,
            column_meta: None,
        });
        assert_eq!(
            plan.statements[0].sql,
            r#"INSERT INTO "users" ("id", "username", "age", "active") VALUES (3, 'charlie', NULL, 0)"#
        );
        assert!(plan
            .to_transaction_sql()
            .starts_with("BEGIN TRANSACTION;\n"));
    }

    #[test]
    fn snapshot_postgres_delete() {
        let cols = columns();
        let rows = original_rows();
        let mods = BTreeMap::new();
        let mut deleted = BTreeSet::new();
        deleted.insert(0);
        let pks = vec!["id".into()];
        let plan = generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Postgres,
            table_name: "users",
            schema: Some("public"),
            columns: &cols,
            primary_keys: &pks,
            original_rows: &rows,
            modified_cells: &mods,
            inserted_rows: &[],
            deleted_row_indices: &deleted,
            column_data_types: None,
            column_meta: None,
        });
        assert_eq!(
            plan.statements[0].sql,
            r#"DELETE FROM "public"."users" WHERE "id" = 1"#
        );
    }

    #[test]
    fn buffer_generate_mutation_plan_skips_updates_on_deleted_rows() {
        let mut buf = StagingBuffer::new(["id", "name"], [["1", "a"], ["2", "b"]], ["id"]);
        buf.set_cell(0, 1, "a2");
        buf.toggle_delete_row(0);
        buf.add_row(Some(vec!["3".into(), "c".into()]));
        let plan = buf.generate_mutation_plan(SqlDialect::Postgres, "t", None, None, None);
        assert_eq!(plan.statement_count(), 2);
        assert_eq!(plan.statements[0].mutation_type, MutationType::Insert);
        assert_eq!(plan.statements[1].mutation_type, MutationType::Delete);
        assert_eq!(
            plan.statements[0].sql,
            r#"INSERT INTO "t" ("id", "name") VALUES (3, 'c')"#
        );
        assert_eq!(plan.statements[1].sql, r#"DELETE FROM "t" WHERE "id" = 1"#);
    }

    #[test]
    fn text_column_preserves_literal_null_string() {
        let mut types = BTreeMap::new();
        types.insert("note".into(), "text".into());
        let cols = vec!["id".into(), "note".into()];
        let rows = vec![vec!["1".into(), "hi".into()]];
        let mut mods = BTreeMap::new();
        let mut row0 = BTreeMap::new();
        row0.insert(1, "NULL".into());
        mods.insert(0, row0);
        let deleted = BTreeSet::new();
        let pks = vec!["id".into()];
        let plan = generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Postgres,
            table_name: "t",
            schema: None,
            columns: &cols,
            primary_keys: &pks,
            original_rows: &rows,
            modified_cells: &mods,
            inserted_rows: &[],
            deleted_row_indices: &deleted,
            column_data_types: Some(&types),
            column_meta: None,
        });
        assert_eq!(
            plan.statements[0].sql,
            r#"UPDATE "t" SET "note" = 'NULL' WHERE "id" = 1"#
        );
    }

    /// #2546: COLUMN_TYPE keeps the length, so `tinyint(1)` reaches the
    /// bool branch (TRUE/FALSE literals) while `tinyint(4)` stays numeric.
    #[test]
    fn mysql_tinyint_length_selects_bool_vs_numeric_branch() {
        let mut types = BTreeMap::new();
        types.insert("flag".into(), "tinyint(1)".into());
        types.insert("count".into(), "tinyint(4)".into());
        let cols = vec!["id".into(), "flag".into(), "count".into()];
        let rows = vec![vec!["1".into(), "1".into(), "3".into()]];
        let mut mods = BTreeMap::new();
        let mut row0 = BTreeMap::new();
        row0.insert(1, "0".into());
        row0.insert(2, "0".into());
        mods.insert(0, row0);
        let deleted = BTreeSet::new();
        let pks = vec!["id".into()];
        let plan = generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Mysql,
            table_name: "t",
            schema: None,
            columns: &cols,
            primary_keys: &pks,
            original_rows: &rows,
            modified_cells: &mods,
            inserted_rows: &[],
            deleted_row_indices: &deleted,
            column_data_types: Some(&types),
            column_meta: None,
        });
        assert_eq!(
            plan.statements[0].sql,
            r#"UPDATE `t` SET `flag` = FALSE, `count` = 0 WHERE `id` = 1"#
        );
    }

    /// #2025: `point` / `interval` contain "int" yet are not numeric —
    /// their values are quoted; a real numeric column keeps bare inlining.
    #[test]
    fn point_and_interval_columns_get_quoted_literals() {
        let mut types = BTreeMap::new();
        types.insert("p".into(), "point".into());
        types.insert("dur".into(), "interval".into());
        types.insert("n".into(), "numeric(10,2)".into());
        let cols = vec!["p".into(), "dur".into(), "n".into()];
        let rows = vec![vec!["(1,2)".into(), "1 day".into(), "3.5".into()]];
        let mut mods = BTreeMap::new();
        let mut row0 = BTreeMap::new();
        row0.insert(0, "1.5".into());
        row0.insert(1, "1.5".into());
        row0.insert(2, "1.5".into());
        mods.insert(0, row0);
        let pks: Vec<String> = vec![];
        let plan = generate_plan(GeneratePlanInput {
            dialect: SqlDialect::Postgres,
            table_name: "t",
            schema: None,
            columns: &cols,
            primary_keys: &pks,
            original_rows: &rows,
            modified_cells: &mods,
            inserted_rows: &[],
            deleted_row_indices: &BTreeSet::new(),
            column_data_types: Some(&types),
            column_meta: None,
        });
        assert_eq!(plan.statement_count(), 1);
        assert_eq!(
            plan.statements[0].sql,
            r#"UPDATE "t" SET "p" = '1.5', "dur" = '1.5', "n" = 1.5 WHERE "p" = '(1,2)' AND "dur" = '1 day' AND "n" = 3.5"#
        );
    }
}
