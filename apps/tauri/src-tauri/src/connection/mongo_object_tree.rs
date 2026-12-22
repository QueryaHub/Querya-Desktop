//! Mongo [`ObjectTreeProvider`] (#2624): databases → collections. The
//! counterpart of the SQL schema tree in the universal node model — a
//! collection row IS the tree leaf that opens the documents pane, and
//! its document count rides `SqlObjectNode::badge` as driver data.

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::introspect::TableSchema;
use super::mongo::MongoSession;
use super::object_tree::{enc_segment, ObjectTreeProvider, SqlObjectKind, SqlObjectNode};
use std::sync::Arc;

const DRIVER: DriverKind = DriverKind::Mongo;

/// A `mongo:db:<name>` id → the database name (percent-decoded).
fn db_name(parent_id: &str) -> Option<String> {
    let raw = parent_id.rsplit_once(':').map(|(_, segment)| segment)?;
    // enc_segment's escapes invert: `%3A` → `:` first, then `%25` → `%`.
    let decoded = raw.replace("%3A", ":").replace("%25", "%");
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

/// Object tree backed by a cloned [`MongoSession`] handle.
pub struct MongoObjectTree {
    session: MongoSession,
}

impl MongoObjectTree {
    pub fn new(session: MongoSession) -> Self {
        Self { session }
    }

    fn list_dbs(&self) -> ConnectionResult<Vec<SqlObjectNode>> {
        let names = self.session.list_databases()?;
        let nodes: Vec<SqlObjectNode> = names
            .iter()
            .filter(|name| !name.starts_with("system."))
            .map(|name| {
                SqlObjectNode::new(
                    format!("mongo:db:{}", enc_segment(name)),
                    name.clone(),
                    SqlObjectKind::Database,
                    None,
                    None,
                )
            })
            .collect();
        Ok(nodes)
    }

    fn list_collections(&self, parent_id: &str) -> ConnectionResult<Vec<SqlObjectNode>> {
        let db = db_name(parent_id).ok_or_else(|| {
            ConnectionError::invalid_config(format!(
                "mongo db id has no database segment: {parent_id}"
            ))
        })?;
        let names = self.session.list_collections(&db)?;
        // The count rides the stats call; a failed stats row only blanks
        // the badge — the collection list stays (MongoBrowserView's
        // collStats fallback, same convention).
        let stats = self.session.collection_stats(&db).unwrap_or_default();
        let count_of = |name: &str| {
            stats
                .iter()
                .find(|s| s.name == name)
                .and_then(|s| s.count)
                .map(|c| c.to_string())
        };
        // #2706: the db/parent strings are shared per expansion (Arc),
        // cloned per node instead of re-allocated.
        let db_arc: Arc<str> = Arc::from(db.as_str());
        let parent_arc: Arc<str> = Arc::from(parent_id);
        let nodes: Vec<SqlObjectNode> = names
            .iter()
            .map(|name| {
                SqlObjectNode::new(
                    format!("mongo:db:{}:coll:{}", enc_segment(&db), enc_segment(name)),
                    name.clone(),
                    SqlObjectKind::Collection,
                    Some(Arc::clone(&db_arc)),
                    Some(Arc::clone(&parent_arc)),
                )
                .with_database(Some(Arc::clone(&db_arc)))
                .with_badge(count_of(name))
            })
            .collect();
        Ok(nodes)
    }
}

impl ObjectTreeProvider for MongoObjectTree {
    fn list_children(&self, parent_id: Option<&str>) -> ConnectionResult<Vec<SqlObjectNode>> {
        match parent_id {
            None => self.list_dbs(),
            Some(id) => self.list_collections(id),
        }
    }

    fn describe(&self, _object_id: &str) -> ConnectionResult<TableSchema> {
        // A collection has no column schema — the documents pane reads
        // the documents per view mode, never a TableSchema.
        Err(ConnectionError::UnsupportedDriver { driver: DRIVER })
    }
}
