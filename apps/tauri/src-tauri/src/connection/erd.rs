//! ER diagram catalog DTOs — mirrors Flutter `ErdSchema` / `ErdTable` / `ErdRelation`.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::str::FromStr;

/// The table reference of a relation edge (#2708 #5) — bare `table` or
/// qualified `schema.table` (PG cross-schema names). The two shapes had two
/// ad-hoc codecs (`split_once('.')` retries, `ends_with` filters); now ONE
/// `Display`/`FromStr` pair owns the text and every consumer speaks
/// [`TableName::as_str`]. The canvas wire keeps the plain string.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TableName(String);

impl TableName {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The schema segment when — and only when — the name is qualified.
    pub fn schema(&self) -> Option<&str> {
        self.0.split_once('.').map(|(schema, _)| schema)
    }

    /// The bare table name — the qualified form's table segment.
    pub fn name(&self) -> &str {
        match self.0.split_once('.') {
            Some((_, table)) => table,
            None => &self.0,
        }
    }
}

impl fmt::Display for TableName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for TableName {
    type Err = std::convert::Infallible;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Ok(Self(s.to_owned()))
    }
}

impl From<&str> for TableName {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl From<String> for TableName {
    fn from(value: String) -> Self {
        Self(value)
    }
}

/// Test/catalog comparisons keep their one-word spelling:
/// `relation.from_table == "orders"`.
impl PartialEq<&str> for TableName {
    fn eq(&self, other: &&str) -> bool {
        self.0 == *other
    }
}

/// Column on an ER table card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErdColumn {
    pub name: String,
    pub data_type: String,
    pub is_primary_key: bool,
    pub is_foreign_key: bool,
    pub is_nullable: bool,
    #[serde(default)]
    pub is_unique: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(default)]
    pub is_identity: bool,
    /// The column's comment in the database; None when none (#1279).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    /// The labels of an enum type, in their order (#1280): PostgreSQL enums
    /// (also behind a domain) and MySQL `enum(...)` columns.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub enum_values: Vec<String>,
    /// The base type when the column's type is a PostgreSQL domain (#1280).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_base: Option<String>,
}

/// Table (or view) node on the diagram.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErdTable {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub columns: Vec<ErdColumn>,
    #[serde(default)]
    pub is_view: bool,
    /// The table's comment in the database (`COMMENT ON TABLE`) (#1279).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

/// Foreign key edge: `from_table.from_column` → `to_table.to_column`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErdRelation {
    pub from_table: TableName,
    pub from_column: String,
    pub to_table: TableName,
    pub to_column: String,
    /// Referencing column may be NULL.
    #[serde(default)]
    pub optional: bool,
    /// Referencing side is unique (1:1).
    #[serde(default)]
    pub one_to_one: bool,
}

/// Full (or neighbourhood) schema for the ER canvas.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErdSchema {
    pub tables: Vec<ErdTable>,
    pub relations: Vec<ErdRelation>,
    #[serde(default)]
    pub truncated: bool,
}

impl ErdSchema {
    pub fn empty() -> Self {
        Self {
            tables: Vec::new(),
            relations: Vec::new(),
            truncated: false,
        }
    }

    /// Mark FK flags on columns that appear as relation sources.
    pub fn mark_foreign_keys(&mut self) {
        // #2724 #6: borrowed keys — the old shape cloned BOTH strings per
        // column of every table just to probe the set.
        let fk_cols: HashSet<(&str, &str)> = self
            .relations
            .iter()
            .map(|r| (r.from_table.as_str(), r.from_column.as_str()))
            .collect();
        for t in &mut self.tables {
            // A view never takes the badge: a relation source is always a
            // table. A catalog can pair table+view under one name — the
            // case variant MySQL's CI collation allows (#2282).
            if t.is_view {
                continue;
            }
            for c in &mut t.columns {
                if fk_cols.contains(&(t.name.as_str(), c.name.as_str())) {
                    c.is_foreign_key = true;
                }
            }
        }
    }

    /// Fill `optional` / `one_to_one` from column nullability / uniqueness / PK.
    pub fn annotate_relations(&mut self) {
        // #2724 #6: one borrowed index per schema — table name → columns +
        // PK count, built once, O(1) lookups. The old shape cloned per
        // column check, scanned columns per relation AND re-counted PKs
        // per relation: O(R × C) with allocations for a multi-thousand-
        // relation catalog. Views never enter the index — a same-named view
        // (#2282) must not shadow the table's columns the annotation reads.
        struct TableIndex<'a> {
            columns: HashMap<&'a str, &'a ErdColumn>,
            pk_count: usize,
        }
        let mut by_name: HashMap<&str, TableIndex<'_>> = HashMap::new();
        for t in self.tables.iter().filter(|t| !t.is_view) {
            // or_insert keeps the FIRST duplicate column name — the old
            // per-check `.find` shape's winner; a HashMap collect() would
            // keep the last (#2745 #5).
            let mut columns: HashMap<&str, &ErdColumn> = HashMap::new();
            for c in &t.columns {
                columns.entry(c.name.as_str()).or_insert(c);
            }
            by_name.insert(
                t.name.as_str(),
                TableIndex {
                    columns,
                    pk_count: t.columns.iter().filter(|c| c.is_primary_key).count(),
                },
            );
        }
        for r in &mut self.relations {
            let Some(src) = by_name.get(r.from_table.as_str()) else {
                continue;
            };
            let Some(col) = src.columns.get(r.from_column.as_str()) else {
                continue;
            };
            r.optional = col.is_nullable;
            r.one_to_one = col.is_unique || (col.is_primary_key && src.pk_count == 1);
        }
    }

    /// Keep only tables in `names` and relations whose both ends remain.
    pub fn filter_tables(&mut self, names: &HashSet<String>) {
        self.tables.retain(|t| names.contains(&t.name));
        self.relations.retain(|r| {
            names.contains(r.from_table.as_str()) && names.contains(r.to_table.as_str())
        });
    }
}

/// A catalog text cell: empty and SQL NULL mean none — Flutter `_text`,
/// erd_model.dart:240-244.
pub(crate) fn non_empty(s: Option<String>) -> Option<String> {
    s.map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty() && v != "NULL")
}

/// Undirected BFS around `focus` over FK edges (Flutter `ErdCatalog.neighbourhood`).
pub fn neighbourhood(relations: &[ErdRelation], focus: &str, depth: usize) -> HashSet<String> {
    let mut adjacent: HashMap<&str, HashSet<&str>> = HashMap::new();
    for r in relations {
        adjacent
            .entry(r.from_table.as_str())
            .or_default()
            .insert(r.to_table.as_str());
        adjacent
            .entry(r.to_table.as_str())
            .or_default()
            .insert(r.from_table.as_str());
    }
    let mut seen: HashSet<String> = HashSet::from([focus.to_owned()]);
    let mut frontier: HashSet<String> = HashSet::from([focus.to_owned()]);
    for _ in 0..depth {
        if frontier.is_empty() {
            break;
        }
        let mut next = HashSet::new();
        for t in &frontier {
            if let Some(ns) = adjacent.get(t.as_str()) {
                for n in ns {
                    if seen.insert((*n).to_owned()) {
                        next.insert((*n).to_owned());
                    }
                }
            }
        }
        frontier = next;
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #2708 #5: the one codec — Display/FromStr round-trip both shapes,
    /// the wire stays the plain text, and the catalog comparisons keep the
    /// one-word spelling.
    #[test]
    fn table_name_round_trips_both_shapes() {
        let bare: TableName = "orders".parse().unwrap();
        let qualified: TableName = "shop.orders".parse().unwrap();
        assert_eq!(bare.to_string(), "orders");
        assert_eq!(qualified.to_string(), "shop.orders");
        assert_eq!(bare.schema(), None);
        assert_eq!(qualified.schema(), Some("shop"));
        assert_eq!(qualified.name(), "orders");
        assert_eq!(bare, "orders");
        assert_eq!(serde_json::to_string(&bare).unwrap(), "\"orders\"");
    }

    #[test]
    fn neighbourhood_depth_one() {
        let rels = vec![
            ErdRelation {
                from_table: "orders".into(),
                from_column: "user_id".into(),
                to_table: "users".into(),
                to_column: "id".into(),
                optional: false,
                one_to_one: false,
            },
            ErdRelation {
                from_table: "order_items".into(),
                from_column: "order_id".into(),
                to_table: "orders".into(),
                to_column: "id".into(),
                optional: false,
                one_to_one: false,
            },
        ];
        let n = neighbourhood(&rels, "orders", 1);
        assert!(n.contains("orders"));
        assert!(n.contains("users"));
        assert!(n.contains("order_items"));
        assert_eq!(n.len(), 3);
    }

    #[test]
    fn mark_fk_and_annotate() {
        let mut schema = ErdSchema {
            tables: vec![ErdTable {
                name: "orders".into(),
                schema: None,
                is_view: false,
                comment: None,
                columns: vec![
                    ErdColumn {
                        name: "id".into(),
                        data_type: "INTEGER".into(),
                        is_primary_key: true,
                        is_foreign_key: false,
                        is_nullable: false,
                        is_unique: false,
                        default_value: None,
                        is_identity: true,
                        comment: None,
                        enum_values: Vec::new(),
                        domain_base: None,
                    },
                    ErdColumn {
                        name: "user_id".into(),
                        data_type: "INTEGER".into(),
                        is_primary_key: false,
                        is_foreign_key: false,
                        is_nullable: true,
                        is_unique: false,
                        default_value: None,
                        is_identity: false,
                        comment: None,
                        enum_values: Vec::new(),
                        domain_base: None,
                    },
                ],
            }],
            relations: vec![ErdRelation {
                from_table: "orders".into(),
                from_column: "user_id".into(),
                to_table: "users".into(),
                to_column: "id".into(),
                optional: false,
                one_to_one: false,
            }],
            truncated: false,
        };
        schema.mark_foreign_keys();
        schema.annotate_relations();
        assert!(schema.tables[0].columns[1].is_foreign_key);
        assert!(schema.relations[0].optional);
        assert!(!schema.relations[0].one_to_one);
    }

    /// A table and a view sharing one name (#2282): the relation source is
    /// the TABLE — the view's columns must not shadow it in the annotation
    /// or take the FK badge.
    #[test]
    fn same_name_table_view_prefers_table() {
        let col = |name: &str, nullable: bool| ErdColumn {
            name: name.into(),
            data_type: "INTEGER".into(),
            is_primary_key: false,
            is_foreign_key: false,
            is_nullable: nullable,
            is_unique: false,
            default_value: None,
            is_identity: false,
            comment: None,
            enum_values: Vec::new(),
            domain_base: None,
        };
        let mut schema = ErdSchema {
            tables: vec![
                // The table first — the loader sorts tables before views.
                ErdTable {
                    name: "foo".into(),
                    schema: None,
                    is_view: false,
                    comment: None,
                    columns: vec![col("x", false)],
                },
                ErdTable {
                    name: "foo".into(),
                    schema: None,
                    is_view: true,
                    comment: None,
                    columns: vec![col("x", true)],
                },
            ],
            relations: vec![ErdRelation {
                from_table: "foo".into(),
                from_column: "x".into(),
                to_table: "bar".into(),
                to_column: "id".into(),
                optional: false,
                one_to_one: false,
            }],
            truncated: false,
        };
        schema.mark_foreign_keys();
        schema.annotate_relations();
        // The table's x is NOT NULL — reading the view's nullable x would
        // flip `optional` to true.
        assert!(!schema.relations[0].optional);
        let table = schema.tables.iter().find(|t| !t.is_view).unwrap();
        let view = schema.tables.iter().find(|t| t.is_view).unwrap();
        assert!(table.columns.iter().any(|c| c.is_foreign_key));
        assert!(!view.columns.iter().any(|c| c.is_foreign_key));
    }
}
