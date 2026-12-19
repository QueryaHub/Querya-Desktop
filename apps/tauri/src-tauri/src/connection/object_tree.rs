//! Driver-agnostic SQL object tree (schemas → folders → objects → columns).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::introspect::TableSchema;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Catalog node kinds. Extra variants reserved for later driver epics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlObjectKind {
    /// #2109 — PG tree database level (connection → databases → schemas);
    /// Flutter pg_tree parity: connections_panel_pg_tree.dart:3.
    Database,
    Schema,
    /// Virtual group under a schema (Tables, Functions, Indexes, …).
    Folder,
    Table,
    View,
    MaterializedView,
    Column,
    Index,
    Trigger,
    Function,
    Procedure,
    Sequence,
    /// User-defined type (enum / composite / domain / range).
    #[serde(rename = "type")]
    Type,
    /// #2109 — per-database tool row listing pg_extension.
    Extension,
    /// #2109 — per-database tool row listing FDWs + foreign servers.
    ForeignData,
    /// #2109 — the "Schemas (N)" group row a PG database nests its
    /// schemas inside (Flutter pg_tree parity:
    /// connections_panel_pg_tree.dart:313 `_PgSchemasNode`).
    Schemas,
    /// #2624 — a Mongo collection: the NoSQL leaf of the universal tree
    /// (database → collection), the counterpart of SQL's table row.
    Collection,
    /// #2624 — one Redis key: the leaf of the redis branch (db → key).
    /// The type badge rides `SqlObjectNode::badge`.
    Key,
}

/// #2731 #14 — the ONE pg_class `relkind` → kind mapping. The relation
/// tree and the row-count batch must not disagree on what a view is; a
/// new relkind lands here and both follow.
pub fn pg_relation_kind(relkind: &str) -> SqlObjectKind {
    match relkind {
        "v" => SqlObjectKind::View,
        "m" => SqlObjectKind::MaterializedView,
        _ => SqlObjectKind::Table,
    }
}

/// #2731 #14 — the ONE MySQL `information_schema.TABLE_TYPE` → kind
/// mapping. `None` = a type no relation node carries (the count batch
/// degrades those to `Table`, the tree drops them).
///
/// #2784 note: the pre-#14 tree mapping DROPPED "MATERIALIZED VIEW"
/// (only the count batch carried it); a driver/engine that reports the
/// type now grows tree nodes it never had. Dormant on MySQL proper
/// (information_schema.TABLES never reports it there) — the intended
/// single-source consequence of #14.
pub fn mysql_relation_kind(table_type: &str) -> Option<SqlObjectKind> {
    match table_type {
        "VIEW" | "SYSTEM VIEW" => Some(SqlObjectKind::View),
        "BASE TABLE" => Some(SqlObjectKind::Table),
        "MATERIALIZED VIEW" => Some(SqlObjectKind::MaterializedView),
        _ => None,
    }
}

/// Schema-level folder keys (Flutter `connections_panel_pg_tree` parity).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchemaFolderKind {
    Tables,
    Views,
    MaterializedViews,
    Functions,
    Sequences,
    Indexes,
    Triggers,
    Types,
}

impl SchemaFolderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tables => "tables",
            Self::Views => "views",
            Self::MaterializedViews => "materialized_views",
            Self::Functions => "functions",
            Self::Sequences => "sequences",
            Self::Indexes => "indexes",
            Self::Triggers => "triggers",
            Self::Types => "types",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Tables => "Tables",
            Self::Views => "Views",
            Self::MaterializedViews => "Materialized views",
            Self::Functions => "Functions",
            Self::Sequences => "Sequences",
            Self::Indexes => "Indexes",
            Self::Triggers => "Triggers",
            Self::Types => "Types",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|folder| folder.as_str() == s)
    }

    pub const ALL: [Self; 8] = [
        Self::Tables,
        Self::Views,
        Self::MaterializedViews,
        Self::Functions,
        Self::Sequences,
        Self::Indexes,
        Self::Triggers,
        Self::Types,
    ];
}

/// #2109 — the per-database tool rows a database node shows above its
/// schemas (Flutter pg_tree parity: connections_panel_pg_tree.dart:161-180
/// — the Extensions and Foreign data rows come first).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbToolKind {
    Extensions,
    ForeignData,
}

impl DbToolKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Extensions => "extension",
            Self::ForeignData => "foreign_data",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Extensions => "Extensions",
            Self::ForeignData => "Foreign data",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.as_str() == s)
    }

    /// The tree node kind this tool row renders as.
    pub fn kind(self) -> SqlObjectKind {
        match self {
            Self::Extensions => SqlObjectKind::Extension,
            Self::ForeignData => SqlObjectKind::ForeignData,
        }
    }

    pub const ALL: [Self; 2] = [Self::Extensions, Self::ForeignData];
}

impl SqlObjectKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Database => "database",
            Self::Schema => "schema",
            Self::Folder => "folder",
            Self::Table => "table",
            Self::View => "view",
            Self::MaterializedView => "materialized_view",
            Self::Column => "column",
            Self::Index => "index",
            Self::Trigger => "trigger",
            Self::Function => "function",
            Self::Procedure => "procedure",
            Self::Sequence => "sequence",
            Self::Type => "type",
            Self::Extension => "extension",
            Self::ForeignData => "foreign_data",
            Self::Schemas => "schemas",
            Self::Collection => "collection",
            Self::Key => "key",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "database" => Some(Self::Database),
            "schema" => Some(Self::Schema),
            "folder" => Some(Self::Folder),
            "table" => Some(Self::Table),
            "view" => Some(Self::View),
            "materialized_view" => Some(Self::MaterializedView),
            "column" => Some(Self::Column),
            "index" => Some(Self::Index),
            "trigger" => Some(Self::Trigger),
            "function" => Some(Self::Function),
            "procedure" => Some(Self::Procedure),
            "sequence" => Some(Self::Sequence),
            "type" => Some(Self::Type),
            "extension" => Some(Self::Extension),
            "foreign_data" => Some(Self::ForeignData),
            "schemas" => Some(Self::Schemas),
            _ => None,
        }
    }

    pub fn is_expandable(self) -> bool {
        matches!(
            self,
            Self::Database
                | Self::Schema
                | Self::Folder
                | Self::Schemas
                | Self::Table
                | Self::View
                | Self::MaterializedView
        )
    }

    pub fn is_relation(self) -> bool {
        matches!(self, Self::Table | Self::View | Self::MaterializedView)
    }
}

/// Stable tree node shared across IPC and UI.
/// #2706: the sibling-invariant strings (schema/database/parent_id) are
/// `Arc<str>` — a 500-table expansion shared ONE allocation per value
/// instead of cloning it per node. Wire-identical: serde serializes
/// `Arc<str>` as the same JSON string, so the TS types do not move.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct SqlObjectNode {
    /// Durable id, e.g. `sqlite:table:main:users`.
    pub id: String,
    pub name: String,
    pub kind: SqlObjectKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<Arc<str>>,
    /// #2109 review — the PG database this node belongs to: the database
    /// the node's own query ran against, so a UI can disambiguate two
    /// same-named schemas under different databases without parsing the id.
    /// `None` for Database nodes (their name IS the database) and for the
    /// flat sqlite/mysql trees (mysql's `schema` field already IS the
    /// database; sqlite is single-file).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<Arc<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<Arc<str>>,
    pub expandable: bool,
    /// #2624 — the driver's per-node metadata rendered as a trailing
    /// badge (a Redis key's type, a Mongo collection's document count, a
    /// redis db's key count). `None` = no badge: the badge IS data the
    /// driver fills, never a per-DB render fork.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
}

impl SqlObjectNode {
    pub fn new(
        id: String,
        name: String,
        kind: SqlObjectKind,
        schema: Option<Arc<str>>,
        parent_id: Option<Arc<str>>,
    ) -> Self {
        Self {
            id,
            name,
            kind,
            schema,
            // #2109 review: builders keep the 5-arg `new` stable — only
            // the PG tree sets a database, via [`with_database`].
            database: None,
            parent_id,
            expandable: kind.is_expandable(),
            badge: None,
        }
    }

    /// #2624 — builder-style driver metadata badge (the NoSQL providers'
    /// key type / doc count); the SQL providers keep `None`.
    pub fn with_badge(mut self, badge: Option<String>) -> Self {
        self.badge = badge;
        self
    }

    /// #2109 review — builder-style database segment: the PG tree stamps
    /// each node with the database its query ran against (Database nodes
    /// and the flat sqlite/mysql providers keep `None`).
    pub fn with_database(mut self, database: Option<Arc<str>>) -> Self {
        self.database = database;
        self
    }
}

/// Per-connection object tree. Drivers implement; registry returns Arc.
pub trait ObjectTreeProvider: Send + Sync {
    fn list_children(&self, parent_id: Option<&str>) -> ConnectionResult<Vec<SqlObjectNode>>;
    fn describe(&self, object_id: &str) -> ConnectionResult<TableSchema>;
}

/// Append one encoded segment — single pass (#2706): a segment without
/// `%`/`:` (the overwhelmingly common case) copies verbatim; the old
/// double-`.replace()` shape allocated twice per segment even when
/// nothing needed escaping.
fn write_enc_segment(out: &mut String, s: &str) {
    if !s.contains('%') && !s.contains(':') {
        out.push_str(s);
        return;
    }
    for ch in s.chars() {
        match ch {
            '%' => out.push_str("%25"),
            ':' => out.push_str("%3A"),
            _ => out.push(ch),
        }
    }
}

/// Encode a path segment so `:` / `%` in names do not break ids.
pub fn enc_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    write_enc_segment(&mut out, s);
    out
}

pub fn dec_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = &s[i + 1..i + 3];
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v as char);
                i += 3;
                continue;
            }
        }
        // Push the whole char, not one byte: `enc_segment` lets non-ASCII
        // through as raw UTF-8, and a byte-wise `bytes[i] as char` mojibake
        // it back (every byte becoming a separate U+00xx char, so a
        // non-ASCII table name never matched its own rows again — #2268
        // review). '%' and ':' — the only escaped bytes — are ASCII, so
        // every non-escape position starts a char boundary.
        let ch = s[i..]
            .chars()
            .next()
            .expect("i < len leaves a non-empty slice");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// #2706: the single-pass id writer — `driver:<kind>:[<db>:]<seg>…` in
/// ONE presized String. The old shape paid up to ~6 allocations per id
/// (format!'s buffer + `db_seg`'s format! + two double-`.replace()`
/// pairs); a 500-table expansion reclaimed thousands of small Strings.
/// The wire shape is unchanged — `dec_segment` still round-trips it.
fn id_with(driver: DriverKind, kind: &str, database: Option<&str>, segments: &[&str]) -> String {
    let mut out = String::with_capacity(
        driver.as_str().len()
            + kind.len()
            + 1
            + database.map_or(0, str::len)
            + segments.iter().map(|s| s.len()).sum::<usize>()
            + segments.len(),
    );
    out.push_str(driver.as_str());
    out.push(':');
    out.push_str(kind);
    if let Some(db) = database {
        out.push(':');
        write_enc_segment(&mut out, db);
    }
    for seg in segments {
        out.push(':');
        write_enc_segment(&mut out, seg);
    }
    out
}

/// #2109: `driver:database:<db>` — the PG tree's database-level node id.
pub fn database_id(driver: DriverKind, database: &str) -> String {
    id_with(driver, "database", None, &[database])
}

/// #2109: `driver:<tool>:<db>` — a per-database tool row (Extensions /
/// Foreign data) id.
pub fn db_tool_id(driver: DriverKind, tool: DbToolKind, database: &str) -> String {
    id_with(driver, tool.as_str(), None, &[database])
}

/// #2109: `driver:schemas:<db>` — the "Schemas (N)" group row a PG
/// database nests its schemas inside (Flutter pg_tree parity:
/// connections_panel_pg_tree.dart:313 `_PgSchemasNode`).
pub fn schemas_folder_id(driver: DriverKind, database: &str) -> String {
    id_with(driver, "schemas", None, &[database])
}

pub fn schema_id(driver: DriverKind, database: Option<&str>, schema: &str) -> String {
    id_with(driver, "schema", database, &[schema])
}

pub fn folder_id(
    driver: DriverKind,
    database: Option<&str>,
    schema: &str,
    folder: SchemaFolderKind,
) -> String {
    id_with(driver, "folder", database, &[schema, folder.as_str()])
}

pub fn relation_id(
    driver: DriverKind,
    database: Option<&str>,
    kind: SqlObjectKind,
    schema: &str,
    name: &str,
) -> String {
    debug_assert!(kind.is_relation());
    id_with(driver, kind.as_str(), database, &[schema, name])
}

/// Column ids carry their parent relation's kind (#2282 review): a table
/// and a view can share one schema+name, and a kind-less id would collide
/// between the two — the kind segment is inherited from the parent, so
/// uniqueness comes from `relation_id` instead of being re-derived.
pub fn column_id(
    driver: DriverKind,
    database: Option<&str>,
    kind: SqlObjectKind,
    schema: &str,
    table: &str,
    column: &str,
) -> String {
    debug_assert!(kind.is_relation());
    id_with(driver, kind.as_str(), database, &[schema, table, column])
}

/// Schema-scoped object (function / sequence / type / …).
pub fn named_object_id(
    driver: DriverKind,
    database: Option<&str>,
    kind: SqlObjectKind,
    schema: &str,
    name: &str,
) -> String {
    id_with(driver, kind.as_str(), database, &[schema, name])
}

/// Index or trigger scoped to a relation: `driver:kind:[db:]schema:table:name`.
pub fn relation_child_id(
    driver: DriverKind,
    database: Option<&str>,
    kind: SqlObjectKind,
    schema: &str,
    table: &str,
    name: &str,
) -> String {
    id_with(driver, kind.as_str(), database, &[schema, table, name])
}

/// Parsed object id. `database` carries the #2109 database segment —
/// PG ids are db-scoped (`Some`), sqlite/mysql ids stay flat (`None`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedObjectId {
    /// #2109 — `driver:database:<db>`: the PG tree's database node.
    Database {
        driver: DriverKind,
        database: String,
    },
    /// #2109 — `driver:<tool>:<db>`: a per-database tool row (Extensions /
    /// Foreign data).
    DbTool {
        driver: DriverKind,
        tool: DbToolKind,
        database: String,
    },
    /// #2109 — `driver:schemas:<db>`: the "Schemas (N)" group row under a
    /// database; its children are the database's schemas.
    SchemasFolder {
        driver: DriverKind,
        database: String,
    },
    Schema {
        driver: DriverKind,
        database: Option<String>,
        schema: String,
    },
    Folder {
        driver: DriverKind,
        database: Option<String>,
        schema: String,
        folder: SchemaFolderKind,
    },
    Relation {
        driver: DriverKind,
        database: Option<String>,
        kind: SqlObjectKind,
        schema: String,
        name: String,
    },
    Column {
        driver: DriverKind,
        database: Option<String>,
        /// Parent relation kind — the id's second segment (#2282 review).
        kind: SqlObjectKind,
        schema: String,
        table: String,
        column: String,
    },
    /// Function / sequence / type / procedure under a schema.
    Named {
        driver: DriverKind,
        database: Option<String>,
        kind: SqlObjectKind,
        schema: String,
        name: String,
    },
    /// Index / trigger under a relation.
    RelationChild {
        driver: DriverKind,
        database: Option<String>,
        kind: SqlObjectKind,
        schema: String,
        table: String,
        name: String,
    },
}

impl ParsedObjectId {
    /// #2109: the database segment the id carries — `Some` for every
    /// PG db-scoped shape, `None` for flat sqlite/mysql ids. Data paths
    /// (query streams, staging, ERD) route through this instead of
    /// dropping the segment.
    pub fn database(&self) -> Option<&str> {
        match self {
            Self::Database { database, .. }
            | Self::DbTool { database, .. }
            | Self::SchemasFolder { database, .. } => Some(database),
            Self::Schema { database, .. }
            | Self::Folder { database, .. }
            | Self::Relation { database, .. }
            | Self::Column { database, .. }
            | Self::Named { database, .. }
            | Self::RelationChild { database, .. } => database.as_deref(),
        }
    }
}

fn bad_id(msg: impl Into<String>) -> ConnectionError {
    ConnectionError::invalid_config(msg)
}

fn parse_driver(s: &str) -> ConnectionResult<DriverKind> {
    match s {
        "sqlite" => Ok(DriverKind::Sqlite),
        "postgres" => Ok(DriverKind::Postgres),
        "mysql" => Ok(DriverKind::Mysql),
        other => Err(bad_id(format!("unknown driver in object id: {other}"))),
    }
}

/// Parse a tree object id into its pieces.
///
/// Shapes: `driver:database:<db>` / `driver:<tool>:<db>` /
/// `driver:schemas:<db>` are three segments whatever the driver (#2109);
/// every other id is `driver:<kind>:[<db>:]<schema>…` — PG ids carry the
/// database segment right after the kind, mysql/sqlite ids stay flat.
/// #2109 review: a PG id that does not parse db-scoped retries FLAT, so
/// the pre-#2109 shapes (`postgres:schema:public`,
/// `postgres:table:shop:customers`) still resolve — today's producers
/// always emit the db-scoped form, but persisted/replayed ids would not
/// break on the database level.
pub fn parse_object_id(id: &str) -> ConnectionResult<ParsedObjectId> {
    let parts: Vec<&str> = id.split(':').collect();
    if parts.len() < 3 {
        return Err(bad_id(format!("invalid object id: {id}")));
    }
    let driver = parse_driver(parts[0])?;
    let kind = SqlObjectKind::parse(parts[1])
        .ok_or_else(|| bad_id(format!("unknown object kind in id: {id}")))?;

    // #2109: database / tool / schemas-group ids are three segments
    // whatever the driver.
    if parts.len() == 3 {
        if let Some(tool) = DbToolKind::parse(parts[1]) {
            return Ok(ParsedObjectId::DbTool {
                driver: driver.clone(),
                tool,
                database: dec_segment(parts[2]),
            });
        }
        if kind == SqlObjectKind::Database {
            return Ok(ParsedObjectId::Database {
                driver: driver.clone(),
                database: dec_segment(parts[2]),
            });
        }
        if kind == SqlObjectKind::Schemas {
            return Ok(ParsedObjectId::SchemasFolder {
                driver: driver.clone(),
                database: dec_segment(parts[2]),
            });
        }
    }

    // One arm-table over `(database, rest)` so the db-scoped and flat
    // forms share it — `rest` is `[schema…]` for both.
    let parse_shape = |database: Option<&str>, rest: &[&str]| -> Option<ParsedObjectId> {
        let owned_db = database.map(dec_segment);
        match kind {
            SqlObjectKind::Schema if rest.len() == 1 => Some(ParsedObjectId::Schema {
                driver: driver.clone(),
                database: owned_db,
                schema: dec_segment(rest[0]),
            }),
            SqlObjectKind::Folder if rest.len() == 2 => {
                let folder = SchemaFolderKind::parse(rest[1])?;
                Some(ParsedObjectId::Folder {
                    driver: driver.clone(),
                    database: owned_db,
                    schema: dec_segment(rest[0]),
                    folder,
                })
            }
            SqlObjectKind::Table | SqlObjectKind::View | SqlObjectKind::MaterializedView
                if rest.len() == 2 =>
            {
                Some(ParsedObjectId::Relation {
                    driver: driver.clone(),
                    database: owned_db,
                    kind,
                    schema: dec_segment(rest[0]),
                    name: dec_segment(rest[1]),
                })
            }
            // Kind-bearing column ids: `driver:<relkind>:[db:]schema:table:column`
            // (#2282 review) — the relkind segment is the parent's.
            SqlObjectKind::Table | SqlObjectKind::View | SqlObjectKind::MaterializedView
                if rest.len() == 3 =>
            {
                Some(ParsedObjectId::Column {
                    driver: driver.clone(),
                    database: owned_db,
                    kind,
                    schema: dec_segment(rest[0]),
                    table: dec_segment(rest[1]),
                    column: dec_segment(rest[2]),
                })
            }
            // Legacy kind-less column ids: `driver:column:[db:]schema:table:column`.
            SqlObjectKind::Column if rest.len() == 3 => Some(ParsedObjectId::Column {
                driver: driver.clone(),
                database: owned_db,
                kind: SqlObjectKind::Column,
                schema: dec_segment(rest[0]),
                table: dec_segment(rest[1]),
                column: dec_segment(rest[2]),
            }),
            SqlObjectKind::Function
            | SqlObjectKind::Procedure
            | SqlObjectKind::Sequence
            | SqlObjectKind::Type
                if rest.len() == 2 =>
            {
                Some(ParsedObjectId::Named {
                    driver: driver.clone(),
                    database: owned_db,
                    kind,
                    schema: dec_segment(rest[0]),
                    name: dec_segment(rest[1]),
                })
            }
            SqlObjectKind::Index | SqlObjectKind::Trigger if rest.len() == 3 => {
                Some(ParsedObjectId::RelationChild {
                    driver: driver.clone(),
                    database: owned_db,
                    kind,
                    schema: dec_segment(rest[0]),
                    table: dec_segment(rest[1]),
                    name: dec_segment(rest[2]),
                })
            }
            _ => None,
        }
    };

    // #2109: PG ids carry the database segment right after the kind; the
    // mysql/sqlite ids that exist today stay flat. When a PG id has no
    // db-scoped shape, retry FLAT so the pre-#2109 ids (postgres:schema:
    // public, postgres:table:shop:customers) still resolve (#2109 review).
    //
    // The one shape db-scoped-first SHADOWS (pinned by
    // `legacy_kind_bearing_column_id_reads_as_relation`): a 5-segment
    // kind-bearing column id — `postgres:table:shop:customers:id`, the
    // pre-#2109 COLUMN form — reads as Relation{db: "shop", schema:
    // "customers", name: "id"} instead of the flat Column reading. That
    // is deliberate: every PG id today's producers emit carries the
    // database segment, and nothing persists object ids across sessions
    // (the shellNav `objectId` is an in-memory ref), so a fresh
    // 6-segment column id always wins the same prefix over a replayed
    // legacy one — the flat retry only rescues ids the db-scoped parse
    // cannot place at all.
    let parsed = if driver == DriverKind::Postgres {
        parse_shape(Some(parts[2]), &parts[3..])
    } else {
        None
    };
    let parsed = parsed.or_else(|| parse_shape(None, &parts[2..]));
    parsed.ok_or_else(|| bad_id(format!("invalid object id: {id}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_ids_with_colon_in_name() {
        let id = relation_id(
            DriverKind::Sqlite,
            None,
            SqlObjectKind::Table,
            "main",
            "a:b",
        );
        assert_eq!(id, "sqlite:table:main:a%3Ab");
        match parse_object_id(&id).unwrap() {
            ParsedObjectId::Relation { name, schema, .. } => {
                assert_eq!(schema, "main");
                assert_eq!(name, "a:b");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// #2268 review: `enc_segment` passes non-ASCII through as raw UTF-8,
    /// so the codec has to round-trip what it encodes — a byte-wise
    /// `dec_segment` mojibake it back and non-ASCII names stopped matching
    /// their own rows.
    #[test]
    fn segment_codec_round_trips_non_ascii_names() {
        for name in [
            "таблица",
            "таблица́",
            "表",
            "tblÜnicode",
            "a:b%c",
            "%3A",
            ":",
            "100% done",
        ] {
            assert_eq!(dec_segment(&enc_segment(name)), name, "round-trip {name:?}");
        }
        let id = relation_id(
            DriverKind::Mysql,
            None,
            SqlObjectKind::Table,
            "shop",
            "таблица",
        );
        match parse_object_id(&id).unwrap() {
            ParsedObjectId::Relation { name, schema, .. } => {
                assert_eq!(name, "таблица");
                assert_eq!(schema, "shop");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn column_id_round_trip() {
        let id = column_id(
            DriverKind::Sqlite,
            None,
            SqlObjectKind::Table,
            "main",
            "users",
            "id",
        );
        assert_eq!(id, "sqlite:table:main:users:id");
        match parse_object_id(&id).unwrap() {
            ParsedObjectId::Column {
                kind,
                schema,
                table,
                column,
                ..
            } => {
                assert_eq!(kind, SqlObjectKind::Table);
                assert_eq!(schema, "main");
                assert_eq!(table, "users");
                assert_eq!(column, "id");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// #2109: the PG folder/function ids are db-scoped — the database
    /// segment sits right after the kind segment.
    #[test]
    fn folder_and_function_ids_round_trip() {
        let fid = folder_id(
            DriverKind::Postgres,
            Some("querya"),
            "shop",
            SchemaFolderKind::Functions,
        );
        assert_eq!(fid, "postgres:folder:querya:shop:functions");
        match parse_object_id(&fid).unwrap() {
            ParsedObjectId::Folder {
                folder,
                schema,
                database,
                ..
            } => {
                assert_eq!(database.as_deref(), Some("querya"));
                assert_eq!(schema, "shop");
                assert_eq!(folder, SchemaFolderKind::Functions);
            }
            other => panic!("unexpected {other:?}"),
        }

        let fn_id = named_object_id(
            DriverKind::Postgres,
            Some("querya"),
            SqlObjectKind::Function,
            "shop",
            "total_orders",
        );
        match parse_object_id(&fn_id).unwrap() {
            ParsedObjectId::Named {
                kind,
                name,
                database,
                ..
            } => {
                assert_eq!(kind, SqlObjectKind::Function);
                assert_eq!(name, "total_orders");
                assert_eq!(database.as_deref(), Some("querya"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// #2109: the database-level and tool-row ids round-trip.
    #[test]
    fn database_and_tool_ids_round_trip() {
        let db_id = database_id(DriverKind::Postgres, "querya");
        assert_eq!(db_id, "postgres:database:querya");
        match parse_object_id(&db_id).unwrap() {
            ParsedObjectId::Database { database, .. } => {
                assert_eq!(database, "querya");
            }
            other => panic!("unexpected {other:?}"),
        }

        let ext_id = db_tool_id(DriverKind::Postgres, DbToolKind::Extensions, "querya");
        assert_eq!(ext_id, "postgres:extension:querya");
        match parse_object_id(&ext_id).unwrap() {
            ParsedObjectId::DbTool { tool, database, .. } => {
                assert_eq!(tool, DbToolKind::Extensions);
                assert_eq!(database, "querya");
            }
            other => panic!("unexpected {other:?}"),
        }

        let fdw_id = db_tool_id(DriverKind::Postgres, DbToolKind::ForeignData, "analytics");
        assert_eq!(fdw_id, "postgres:foreign_data:analytics");
        match parse_object_id(&fdw_id).unwrap() {
            ParsedObjectId::DbTool { tool, database, .. } => {
                assert_eq!(tool, DbToolKind::ForeignData);
                assert_eq!(database, "analytics");
            }
            other => panic!("unexpected {other:?}"),
        }

        // #2109 review: the "Schemas (N)" group row id round-trips.
        let sg_id = schemas_folder_id(DriverKind::Postgres, "querya");
        assert_eq!(sg_id, "postgres:schemas:querya");
        match parse_object_id(&sg_id).unwrap() {
            ParsedObjectId::SchemasFolder { database, .. } => {
                assert_eq!(database, "querya");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// #2109 review: the pre-#2109 flat PG ids (no database segment) still
    /// parse — the db-scoped split finds no arm for them, so the parse
    /// retries flat. Nothing emits those shapes today; a persisted or
    /// replayed id must not break on the database level.
    #[test]
    fn legacy_flat_pg_ids_still_parse() {
        match parse_object_id("postgres:schema:public").unwrap() {
            ParsedObjectId::Schema {
                database, schema, ..
            } => {
                assert_eq!(database, None);
                assert_eq!(schema, "public");
            }
            other => panic!("unexpected {other:?}"),
        }
        match parse_object_id("postgres:table:shop:customers").unwrap() {
            ParsedObjectId::Relation {
                database,
                schema,
                name,
                kind,
                ..
            } => {
                assert_eq!(database, None);
                assert_eq!(schema, "shop");
                assert_eq!(name, "customers");
                assert_eq!(kind, SqlObjectKind::Table);
            }
            other => panic!("unexpected {other:?}"),
        }
        // A db-scoped id keeps its database segment — the flat retry only
        // runs when the db-scoped parse finds no arm.
        match parse_object_id("postgres:schema:querya:public").unwrap() {
            ParsedObjectId::Schema {
                database, schema, ..
            } => {
                assert_eq!(database.as_deref(), Some("querya"));
                assert_eq!(schema, "public");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// #2109 review: pin the parser differential at the db-scoped-first
    /// block — the pre-#2109 kind-bearing column id
    /// (`postgres:table:shop:customers:id`) reads as a db-scoped RELATION
    /// (the flat Column reading is shadowed, deliberately — see the
    /// comment in `parse_object_id`), while today's 6-segment column ids
    /// still round-trip to Column with their database.
    #[test]
    fn legacy_kind_bearing_column_id_reads_as_relation() {
        // (a) the shadowed legacy shape: 5 segments parse db-scoped.
        match parse_object_id("postgres:table:shop:customers:id").unwrap() {
            ParsedObjectId::Relation {
                database,
                kind,
                schema,
                name,
                ..
            } => {
                assert_eq!(database.as_deref(), Some("shop"));
                assert_eq!(kind, SqlObjectKind::Table);
                assert_eq!(schema, "customers");
                assert_eq!(name, "id");
            }
            other => panic!("unexpected {other:?}"),
        }
        // (b) the current 6-segment column id round-trips to Column.
        let cid = column_id(
            DriverKind::Postgres,
            Some("querya"),
            SqlObjectKind::Table,
            "shop",
            "customers",
            "id",
        );
        assert_eq!(cid, "postgres:table:querya:shop:customers:id");
        match parse_object_id(&cid).unwrap() {
            ParsedObjectId::Column {
                database,
                kind,
                schema,
                table,
                column,
                ..
            } => {
                assert_eq!(database.as_deref(), Some("querya"));
                assert_eq!(kind, SqlObjectKind::Table);
                assert_eq!(schema, "shop");
                assert_eq!(table, "customers");
                assert_eq!(column, "id");
            }
            other => panic!("unexpected {other:?}"),
        }
        // Flat ids report no database whatever the segment count.
        assert_eq!(
            parse_object_id("mysql:table:shop:customers:id")
                .unwrap()
                .database(),
            None
        );
    }

    /// #2109: every db-scoped PG shape round-trips with its database.
    #[test]
    fn db_scoped_ids_round_trip() {
        let sid = schema_id(DriverKind::Postgres, Some("querya"), "public");
        assert_eq!(sid, "postgres:schema:querya:public");
        match parse_object_id(&sid).unwrap() {
            ParsedObjectId::Schema {
                database, schema, ..
            } => {
                assert_eq!(database.as_deref(), Some("querya"));
                assert_eq!(schema, "public");
            }
            other => panic!("unexpected {other:?}"),
        }

        let rid = relation_id(
            DriverKind::Postgres,
            Some("querya"),
            SqlObjectKind::Table,
            "shop",
            "customers",
        );
        assert_eq!(rid, "postgres:table:querya:shop:customers");
        match parse_object_id(&rid).unwrap() {
            ParsedObjectId::Relation {
                database,
                kind,
                schema,
                name,
                ..
            } => {
                assert_eq!(database.as_deref(), Some("querya"));
                assert_eq!(kind, SqlObjectKind::Table);
                assert_eq!(schema, "shop");
                assert_eq!(name, "customers");
            }
            other => panic!("unexpected {other:?}"),
        }

        let cid = column_id(
            DriverKind::Postgres,
            Some("querya"),
            SqlObjectKind::Table,
            "shop",
            "customers",
            "id",
        );
        assert_eq!(cid, "postgres:table:querya:shop:customers:id");
        match parse_object_id(&cid).unwrap() {
            ParsedObjectId::Column {
                database,
                schema,
                table,
                column,
                ..
            } => {
                assert_eq!(database.as_deref(), Some("querya"));
                assert_eq!(schema, "shop");
                assert_eq!(table, "customers");
                assert_eq!(column, "id");
            }
            other => panic!("unexpected {other:?}"),
        }

        let idx_id = relation_child_id(
            DriverKind::Postgres,
            Some("querya"),
            SqlObjectKind::Index,
            "shop",
            "customers",
            "customers_pkey",
        );
        assert_eq!(
            idx_id,
            "postgres:index:querya:shop:customers:customers_pkey"
        );
        match parse_object_id(&idx_id).unwrap() {
            ParsedObjectId::RelationChild {
                database,
                schema,
                table,
                name,
                ..
            } => {
                assert_eq!(database.as_deref(), Some("querya"));
                assert_eq!(schema, "shop");
                assert_eq!(table, "customers");
                assert_eq!(name, "customers_pkey");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// #2109: a database name with `:` survives `enc_segment` like any
    /// other segment.
    #[test]
    fn db_scoped_ids_round_trip_with_colon_database() {
        let id = relation_id(
            DriverKind::Postgres,
            Some("a:b"),
            SqlObjectKind::Table,
            "shop",
            "customers",
        );
        assert_eq!(id, "postgres:table:a%3Ab:shop:customers");
        match parse_object_id(&id).unwrap() {
            ParsedObjectId::Relation { database, name, .. } => {
                assert_eq!(database.as_deref(), Some("a:b"));
                assert_eq!(name, "customers");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// The sqlite/mysql ids that exist today keep their legacy shapes —
    /// no database segment, and the parse reports `None`.
    #[test]
    fn legacy_ids_keep_no_database() {
        let sid = schema_id(DriverKind::Sqlite, None, "main");
        assert_eq!(sid, "sqlite:schema:main");
        let rid = relation_id(
            DriverKind::Mysql,
            None,
            SqlObjectKind::Table,
            "shop",
            "orders",
        );
        assert_eq!(rid, "mysql:table:shop:orders");
        let cid = column_id(
            DriverKind::Sqlite,
            None,
            SqlObjectKind::Table,
            "main",
            "users",
            "id",
        );
        assert_eq!(cid, "sqlite:table:main:users:id");
        for id in [&sid, &rid, &cid] {
            let parsed = parse_object_id(id).unwrap();
            let db = match parsed {
                ParsedObjectId::Schema { database, .. }
                | ParsedObjectId::Relation { database, .. }
                | ParsedObjectId::Column { database, .. } => database,
                other => panic!("unexpected {other:?}"),
            };
            assert!(db.is_none(), "legacy id {id} gained a database");
        }
    }
}
