//! Redis driver via the official `redis` crate (connect + SCAN / GET / SET).

use super::error::{ConnectionError, ConnectionResult};
use super::id::{ConnectionId, DriverKind};
use super::manager::ConnectionSession;
use super::url_sanitize::{strip_userinfo, with_password};
use redis::{Client, Commands, Connection};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};

pub struct RedisSession {
    id: ConnectionId,
    host: String,
    port: u16,
    db: u8,
    conn: Arc<Mutex<Option<Connection>>>,
}

impl RedisSession {
    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn db(&self) -> u8 {
        self.db
    }

    pub fn clone_handle(&self) -> Self {
        Self {
            id: self.id.clone(),
            host: self.host.clone(),
            port: self.port,
            db: self.db,
            conn: Arc::clone(&self.conn),
        }
    }

    pub fn with_connection<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> ConnectionResult<T>,
    ) -> ConnectionResult<T> {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| ConnectionError::io("redis connection lock poisoned"))?;
        let conn = guard
            .as_mut()
            .ok_or_else(|| ConnectionError::Disconnected {
                id: self.id.clone(),
            })?;
        f(conn)
    }

    pub fn ping(&self) -> ConnectionResult<String> {
        self.with_connection(|c| {
            redis::cmd("PING")
                .query::<String>(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    /// SCAN subset — returns next cursor + key page (Flutter `scan` parity).
    pub fn scan(
        &self,
        cursor: u64,
        pattern: Option<&str>,
        count: Option<usize>,
    ) -> ConnectionResult<RedisScanPage> {
        self.with_connection(|c| {
            let mut cmd = redis::cmd("SCAN");
            cmd.arg(cursor);
            if let Some(pat) = pattern {
                if !pat.is_empty() {
                    cmd.arg("MATCH").arg(pat);
                }
            }
            if let Some(n) = count {
                if n > 0 {
                    cmd.arg("COUNT").arg(n);
                }
            }
            let (next_cursor, keys): (u64, Vec<String>) = cmd
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(RedisScanPage { next_cursor, keys })
        })
    }

    pub fn get(&self, key: &str) -> ConnectionResult<Option<String>> {
        self.with_connection(|c| {
            c.get(key)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    pub fn set(&self, key: &str, value: &str) -> ConnectionResult<()> {
        self.with_connection(|c| {
            c.set::<_, _, ()>(key, value)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    pub fn key_type(&self, key: &str) -> ConnectionResult<String> {
        self.with_connection(|c| {
            redis::cmd("TYPE")
                .arg(key)
                .query::<String>(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    pub fn ttl(&self, key: &str) -> ConnectionResult<i64> {
        self.with_connection(|c| {
            redis::cmd("TTL")
                .arg(key)
                .query::<i64>(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))
        })
    }

    /// Flutter `typesAndTtls` subset — TYPE (+ TTL) for a key page.
    /// One pipeline for the whole page: TYPE+TTL were separate round-trips
    /// per key — an 80-key page cost 160 RTTs (#2049). The pipeline is a
    /// single write + single read regardless of key count.
    pub fn types_and_ttls(&self, keys: &[String]) -> ConnectionResult<Vec<RedisKeyMeta>> {
        if keys.is_empty() {
            return Ok(vec![]);
        }
        self.with_connection(|c| {
            let mut pipe = redis::pipe();
            for key in keys {
                pipe.cmd("TYPE").arg(key);
                pipe.cmd("TTL").arg(key);
            }
            let raw: Vec<(String, i64)> = pipe
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(keys
                .iter()
                .zip(raw)
                .map(|(key, (key_type, ttl))| RedisKeyMeta {
                    key: key.clone(),
                    key_type,
                    ttl: Ttl::from_redis(ttl),
                })
                .collect())
        })
    }

    /// Load key contents by TYPE (Flutter `RedisKeyEditor._load` parity).
    pub fn read_key(&self, key: &str) -> ConnectionResult<RedisKeyView> {
        let key_type = self.key_type(key)?;
        let ttl = Ttl::from_redis(self.ttl(key)?);
        match key_type.as_str() {
            "none" => Ok(RedisKeyView::None {
                key: key.to_owned(),
                ttl,
            }),
            "string" => {
                let value = self.get(key)?;
                Ok(RedisKeyView::String {
                    key: key.to_owned(),
                    ttl,
                    value,
                })
            }
            "hash" => self.with_connection(|c| {
                let map: std::collections::HashMap<String, String> = redis::cmd("HGETALL")
                    .arg(key)
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                let mut hash_fields: Vec<RedisHashField> = map
                    .into_iter()
                    .map(|(field, value)| RedisHashField { field, value })
                    .collect();
                hash_fields.sort_by(|a, b| a.field.cmp(&b.field));
                Ok(RedisKeyView::Hash {
                    key: key.to_owned(),
                    ttl,
                    fields: hash_fields,
                })
            }),
            "list" => self.with_connection(|c| {
                let list_values: Vec<String> = redis::cmd("LRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(199)
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(RedisKeyView::List {
                    key: key.to_owned(),
                    ttl,
                    values: list_values,
                })
            }),
            "set" => self.with_connection(|c| {
                let mut set_members: Vec<String> = redis::cmd("SMEMBERS")
                    .arg(key)
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                set_members.sort();
                Ok(RedisKeyView::Set {
                    key: key.to_owned(),
                    ttl,
                    members: set_members,
                })
            }),
            "zset" => self.with_connection(|c| {
                let raw: Vec<(String, f64)> = redis::cmd("ZRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(199)
                    .arg("WITHSCORES")
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                let zset_members = raw
                    .into_iter()
                    .map(|(member, score)| RedisZsetMember { member, score })
                    .collect();
                Ok(RedisKeyView::ZSet {
                    key: key.to_owned(),
                    ttl,
                    members: zset_members,
                })
            }),
            other => Ok(RedisKeyView::Unsupported {
                key: key.to_owned(),
                ttl,
                raw: other.to_owned(),
            }),
        }
    }
}

impl ConnectionSession for RedisSession {
    fn id(&self) -> &ConnectionId {
        &self.id
    }

    fn driver(&self) -> DriverKind {
        DriverKind::Redis
    }

    fn disconnect(&self) -> ConnectionResult<()> {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| ConnectionError::io("redis connection lock poisoned"))?;
        *guard = None;
        Ok(())
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

#[derive(Debug, Clone)]
pub struct RedisConnectParams {
    pub host: String,
    pub port: u16,
    pub password: Option<String>,
    pub username: Option<String>,
    pub db: Option<u8>,
    pub id: Option<ConnectionId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanPage {
    pub next_cursor: u64,
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyMeta {
    pub key: String,
    pub key_type: String,
    pub ttl: Ttl,
}

/// TTL reply without the magic numbers leaking: Redis answers -1 for
/// "exists, no expiry" and -2 for "key absent" (#2115).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Ttl {
    NoExpiry,
    Absent,
    Seconds { seconds: i64 },
}

impl Ttl {
    pub fn from_redis(raw: i64) -> Self {
        match raw {
            -1 => Self::NoExpiry,
            -2 => Self::Absent,
            seconds => Self::Seconds { seconds },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisHashField {
    pub field: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisZsetMember {
    pub member: String,
    pub score: f64,
}

/// Typed key payload for the browser (Flutter `RedisKeyEditor` load) —
/// one variant per Redis type, so a hash view can never carry zset
/// members (#2115). `Unsupported` keeps future types (stream, …)
/// renderable with their raw name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "keyType", rename_all = "lowercase")]
pub enum RedisKeyView {
    None { key: String, ttl: Ttl },
    /// `value` stays `None` only if the key expired between TYPE and GET.
    String {
        key: String,
        ttl: Ttl,
        value: Option<String>,
    },
    Hash {
        key: String,
        ttl: Ttl,
        fields: Vec<RedisHashField>,
    },
    List {
        key: String,
        ttl: Ttl,
        values: Vec<String>,
    },
    Set {
        key: String,
        ttl: Ttl,
        members: Vec<String>,
    },
    ZSet {
        key: String,
        ttl: Ttl,
        members: Vec<RedisZsetMember>,
    },
    Unsupported {
        key: String,
        ttl: Ttl,
        raw: String,
    },
}

/// Open a Redis TCP session and smoke with PING.
pub fn open_redis(params: RedisConnectParams) -> ConnectionResult<RedisSession> {
    let host = params.host.trim();
    if host.is_empty() {
        return Err(ConnectionError::invalid_config("redis host is empty"));
    }
    if params.port == 0 {
        return Err(ConnectionError::invalid_config("redis port is 0"));
    }
    let db = params.db.unwrap_or(0);

    let mut url = if let Some(pw) = params.password.as_deref().filter(|s| !s.is_empty()) {
        let user = params
            .username
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        // redis://user:password@host:port/db
        format!(
            "redis://{}:{}@{}:{}/{}",
            urlencoding_user(user),
            urlencoding_user(pw),
            host,
            params.port,
            db
        )
    } else {
        format!("redis://{}:{}/{}", host, params.port, db)
    };

    // Allow full redis:// URLs in host (advanced paste). Persisted URLs are
    // stripped of userinfo by the command layer (#2021) — re-insert the
    // resolved password so keyring/typed secrets still authenticate.
    if host.contains("://") {
        url = match params.password.as_deref().filter(|s| !s.is_empty()) {
            Some(pw) => with_password(host, params.username.as_deref(), pw),
            None => host.to_owned(),
        };
    }

    let client = Client::open(url.as_str())
        .map_err(|e| ConnectionError::invalid_config(format!("invalid redis url: {e}")))?;

    let mut conn = client
        .get_connection()
        .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;

    let pong: String = redis::cmd("PING")
        .query(&mut conn)
        .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
    if !pong.eq_ignore_ascii_case("PONG") {
        return Err(ConnectionError::driver(
            DriverKind::Redis,
            format!("unexpected PING reply: {pong}"),
        ));
    }

    let id = params
        .id
        .filter(|i| !i.as_str().trim().is_empty())
        .unwrap_or_default();

    Ok(RedisSession {
        id,
        host: strip_userinfo(host),
        port: params.port,
        db,
        conn: Arc::new(Mutex::new(Some(conn))),
    })
}

fn urlencoding_user(s: &str) -> String {
    // Minimal encode for password special chars in redis URL.
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skip_live() -> bool {
        if std::env::var_os("QUERYA_SKIP_REDIS").is_some() {
            eprintln!("skip redis live test (QUERYA_SKIP_REDIS)");
            return true;
        }
        false
    }

    fn live_params() -> RedisConnectParams {
        let url = std::env::var("QUERYA_REDIS_URL").unwrap_or_else(|_| {
            "redis://127.0.0.1:6379/15".into()
        });
        // Parse host/port/db loosely from URL for open_redis host-url path.
        RedisConnectParams {
            host: url,
            port: 6379,
            password: None,
            username: None,
            db: Some(15),
            id: None,
        }
    }

    #[test]
    fn open_rejects_empty_host() {
        let result = open_redis(RedisConnectParams {
            host: "  ".into(),
            port: 6379,
            password: None,
            username: None,
            db: None,
            id: None,
        });
        assert!(matches!(result, Err(ConnectionError::InvalidConfig { .. })));
    }

    #[test]
    fn live_ping_set_get_scan() {
        if skip_live() {
            return;
        }
        let session = match open_redis(live_params()) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip redis live test (connect failed: {e})");
                return;
            }
        };
        assert_eq!(session.ping().unwrap().to_uppercase(), "PONG");

        let key = format!("querya:test:{}", uuid::Uuid::new_v4());
        session.set(&key, "hello").unwrap();
        assert_eq!(session.get(&key).unwrap().as_deref(), Some("hello"));

        let mut cursor = 0u64;
        let mut found = false;
        for _ in 0..32 {
            let page = session
                .scan(cursor, Some("querya:test:*"), Some(50))
                .unwrap();
            if page.keys.iter().any(|k| k == &key) {
                found = true;
                break;
            }
            if page.next_cursor == 0 {
                break;
            }
            cursor = page.next_cursor;
        }
        assert!(found, "SCAN did not return {key}");

        // Cleanup
        let _ = session.with_connection(|c| {
            let _: () = redis::cmd("DEL")
                .arg(&key)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(())
        });

        let hash_key = format!("querya:test:hash:{}", uuid::Uuid::new_v4());
        session
            .with_connection(|c| {
                let _: () = redis::cmd("HSET")
                    .arg(&hash_key)
                    .arg("name")
                    .arg("Ada")
                    .arg("role")
                    .arg("admin")
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(())
            })
            .unwrap();
        let view = session.read_key(&hash_key).unwrap();
        match view {
            RedisKeyView::Hash { fields, .. } => {
                assert!(fields.iter().any(|f| f.field == "name" && f.value == "Ada"));
            }
            other => panic!("expected hash view, got {other:?}"),
        }
        let _ = session.with_connection(|c| {
            let _: () = redis::cmd("DEL")
                .arg(&hash_key)
                .query(c)
                .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
            Ok(())
        });

        session.disconnect().unwrap();
    }

    /// #2049: the whole TYPE+TTL page goes through one pipeline — results
    /// must still line up with the requested key order.
    #[test]
    fn live_types_and_ttls_pipeline() {
        if skip_live() {
            return;
        }
        let session = match open_redis(live_params()) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip redis live test (connect failed: {e})");
                return;
            }
        };
        let str_key = format!("querya:pt:{}", uuid::Uuid::new_v4());
        session.set(&str_key, "v").unwrap();
        session
            .with_connection(|c| {
                let _: () = redis::cmd("EXPIRE")
                    .arg(&str_key)
                    .arg(120)
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(())
            })
            .unwrap();
        let hash_key = format!("querya:pt:h:{}", uuid::Uuid::new_v4());
        session
            .with_connection(|c| {
                let _: () = redis::cmd("HSET")
                    .arg(&hash_key)
                    .arg("f")
                    .arg("v")
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(())
            })
            .unwrap();

        let metas = session.types_and_ttls(&[str_key.clone(), hash_key.clone()]).unwrap();
        assert_eq!(metas.len(), 2, "one meta per requested key");
        assert_eq!(metas[0].key, str_key, "results keep request order");
        assert_eq!(metas[0].key_type, "string");
        assert!(
            matches!(metas[0].ttl, Ttl::Seconds { seconds } if (1..=120).contains(&seconds)),
            "expected a bounded TTL, got {:?}",
            metas[0].ttl
        );
        assert_eq!(metas[1].key, hash_key);
        assert_eq!(metas[1].key_type, "hash");
        assert!(matches!(metas[1].ttl, Ttl::NoExpiry));

        // An empty page short-circuits without touching the connection.
        assert!(session.types_and_ttls(&[]).unwrap().is_empty());

        for k in [&str_key, &hash_key] {
            let _ = session.with_connection(|c| {
                let _: () = redis::cmd("DEL")
                    .arg(k)
                    .query(c)
                    .map_err(|e| ConnectionError::driver(DriverKind::Redis, e.to_string()))?;
                Ok(())
            });
        }
        session.disconnect().unwrap();
    }
}
