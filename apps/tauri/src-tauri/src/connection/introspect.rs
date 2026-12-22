//! Schema introspection DTOs shared across drivers (SQLite first).

use std::sync::Arc;

use super::object_tree::SqlObjectKind;
use serde::{Deserialize, Serialize};

/// Catalog object shown in the object tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct SchemaObject {
    pub name: String,
    pub kind: SchemaObjectKind,
    /// SQLite uses `"main"`; other drivers may use real schema names.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchemaObjectKind {
    Table,
    View,
}

/// Column description for a table or view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct ColumnMeta {
    pub name: String,
    pub data_type: String,
    pub is_nullable: bool,
    pub is_primary_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_key_position: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
}

/// #2100 — one relation's row count in the QuickSwitcher's batch.
/// `database`/`schema`/`name`/`kind` mirror the tree node's identity
/// segments, so the switcher keys a count to its row without parsing the
/// node id. `row_count: None` = the server carries no estimate (an
/// unanalyzed PG relation, a MySQL view); SQLite counts exactly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct RelationRowCount {
    /// The PG database a db-scoped tree's relation lives in; `None` for
    /// the flat sqlite/mysql trees (mysql's `schema` already IS the
    /// database).
    /// #2706: `Arc<str>` — the PG database is shared per database across
    /// every relation row (serde wire-identical).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<Arc<str>>,
    pub schema: String,
    pub name: String,
    pub kind: SqlObjectKind,
    pub row_count: Option<i64>,
}

/// Full table/view describe payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct TableSchema {
    pub table_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub columns: Vec<ColumnMeta>,
    pub primary_keys: Vec<String>,
}
