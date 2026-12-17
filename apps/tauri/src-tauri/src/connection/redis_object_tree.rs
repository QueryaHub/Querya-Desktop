//! Redis [`ObjectTreeProvider`] (#2624): databases → keys. The universal
//! node model is the whole contract — the db row carries the server's
//! INFO keyspace count as its badge, every key row carries its TYPE as
//! the badge, and the sidebar's delimiter folders are the UI's grouping
//! over these flat leaves (the engine in `redisKeyTree.ts`), never a
//! second tree shape here.

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::introspect::TableSchema;
use super::object_tree::{enc_segment, ObjectTreeProvider, SqlObjectKind, SqlObjectNode};
use super::redis::{RedisDbKeyspace, RedisSession};
use std::sync::Arc;

const DRIVER: DriverKind = DriverKind::Redis;

/// One SCAN pass asks for this many keys; the tree stops at the cap so a
/// million-key server cannot flood one expand (the sidebar's mount cap
/// slices further anyway).
const SCAN_CAP: usize = 500;
const SCAN_PAGE: usize = 200;

/// A `redis:db:<n>` id → the db index.
fn db_index(parent_id: &str) -> ConnectionResult<u16> {
    parent_id
        .rsplit(':')
        .next()
        .and_then(|segment| segment.parse::<u16>().ok())
        .ok_or_else(|| {
            ConnectionError::invalid_config(format!("redis db id has no db index: {parent_id}"))
        })
}

/// #2624 (Жучка): the tree shows ACTIVE databases only — an empty db
/// renders nowhere, in the tree or in the view. The server's INFO
/// keyspace counts are the single truth; a denied CONFIG lands on the
/// session's zero-count fallback, which this filter then hides.
pub fn active_keyspaces(keyspace: &[RedisDbKeyspace]) -> Vec<RedisDbKeyspace> {
    keyspace.iter().filter(|ks| ks.keys > 0).cloned().collect()
}

/// Object tree backed by a cloned [`RedisSession`] handle.
pub struct RedisObjectTree {
    session: RedisSession,
}

impl RedisObjectTree {
    pub fn new(session: RedisSession) -> Self {
        Self { session }
    }

    /// The server's ACTIVE databases with their INFO keyspace counts.
    fn list_dbs(&self) -> ConnectionResult<Vec<SqlObjectNode>> {
        let nodes: Vec<SqlObjectNode> = active_keyspaces(&self.session.keyspace()?)
            .into_iter()
            .map(|ks| {
                let count = ks.keys.max(0);
                SqlObjectNode::new(
                    format!("redis:db:{}", ks.db),
                    format!("db{}", ks.db),
                    SqlObjectKind::Database,
                    None,
                    None,
                )
                .with_badge(Some(format!(
                    "{} {}",
                    count,
                    if count == 1 { "key" } else { "keys" }
                )))
            })
            .collect();
        Ok(nodes)
    }

    /// One db's keys, typed. SCAN walks the cursor to the cap; the badge
    /// is the key's type, so the sidebar renders `key TYPE` rows the
    /// same way the old center list did.
    fn list_keys(&self, parent_id: &str) -> ConnectionResult<Vec<SqlObjectNode>> {
        let db = db_index(parent_id)?;
        // #2706: HashSet membership + Vec order — the `keys.contains`
        // inside the SCAN loop was O(n²) String compares up to SCAN_CAP.
        let mut keys: Vec<String> = Vec::with_capacity(SCAN_PAGE);
        let mut seen: std::collections::HashSet<String> =
            std::collections::HashSet::with_capacity(SCAN_PAGE);
        let mut cursor = 0u64;
        loop {
            let page = self
                .session
                .scan(Some(db), cursor, Some("*"), Some(SCAN_PAGE))?;
            for key in page.keys {
                if seen.insert(key.clone()) {
                    keys.push(key);
                }
            }
            cursor = page.next_cursor;
            if cursor == 0 || keys.len() >= SCAN_CAP {
                break;
            }
        }
        keys.truncate(SCAN_CAP);
        let metas = self.session.types_and_ttls(Some(db), &keys)?;
        // #2706: the parent/db strings are shared per expansion (Arc),
        // cloned per node instead of re-allocated.
        let parent_arc: Arc<str> = Arc::from(parent_id);
        let db_arc: Arc<str> = Arc::from(db.to_string());
        let nodes: Vec<SqlObjectNode> = metas
            .iter()
            .map(|meta| {
                SqlObjectNode::new(
                    format!("redis:db:{}:key:{}", db, enc_segment(&meta.key)),
                    meta.key.clone(),
                    SqlObjectKind::Key,
                    None,
                    Some(Arc::clone(&parent_arc)),
                )
                .with_database(Some(Arc::clone(&db_arc)))
                .with_badge(Some(meta.key_type.clone()))
            })
            .collect();
        Ok(nodes)
    }
}

impl ObjectTreeProvider for RedisObjectTree {
    fn list_children(&self, parent_id: Option<&str>) -> ConnectionResult<Vec<SqlObjectNode>> {
        match parent_id {
            None => self.list_dbs(),
            Some(id) => self.list_keys(id),
        }
    }

    fn describe(&self, _object_id: &str) -> ConnectionResult<TableSchema> {
        // A key has no column schema — the value pane reads the content
        // per type, never a TableSchema.
        Err(ConnectionError::UnsupportedDriver { driver: DRIVER })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ks(db: u16, keys: i64) -> RedisDbKeyspace {
        RedisDbKeyspace {
            db,
            keys,
            expires: 0,
        }
    }

    #[test]
    fn empty_databases_are_hidden_and_the_order_survives() {
        // #2624 (Жучка): "пустые не показываем" — the zero-count dbs drop
        // and the active ones keep the server's order.
        let active = active_keyspaces(&[ks(0, 18), ks(1, 0), ks(7, 2), ks(15, 0)]);
        assert_eq!(active.iter().map(|k| k.db).collect::<Vec<_>>(), vec![0, 7],);
        assert!(active_keyspaces(&[ks(0, 0), ks(1, 0)]).is_empty());
    }
}
