//! Postgres execute + batched row streaming (sqlx).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::postgres::PgPool;
use super::query::{self, QueryEvent};
use super::runtime;
use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use futures_util::TryStreamExt;
use serde_json::value::RawValue;
use sqlx::postgres::types::{
    Oid, PgBox, PgCircle, PgInterval, PgLSeg, PgLine, PgMoney, PgPath, PgPoint, PgPolygon, PgRange,
    PgTimeTz,
};
use sqlx::postgres::PgRow;
use sqlx::postgres::{PgTypeInfo, PgValueFormat, PgValueRef};
use sqlx::{
    AssertSqlSafe, Column, Decode, Executor, Row, SqlSafeStr, Statement, TypeInfo, ValueRef,
};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;

const DEFAULT_BATCH: usize = 256;
const DEFAULT_LIMIT: usize = 5_000;

/// Run SQL and emit column / row-batch / done events. Does not buffer the full grid.
///
/// `emit` is `Send + 'static` because the stream is handed to the querya
/// runtime (#2267): an async command's worker thread already has an entered
/// tokio context, and `Runtime::block_on` panics in `enter_runtime` there —
/// the grid hung on `Loading…` forever. The hand-off moves the future
/// (pools are Arc clones, the SQL text and the caller's closure are owned),
/// so every capture must outlive the call.
pub fn execute_streaming(
    pool: &PgPool,
    sql: &str,
    limit: Option<usize>,
    // #2039: the per-driver statement budget from the frontend preference
    // — `Some(secs)` overrides the pool's `statement_timeout` for this
    // query, `Some(0)` disables it ("No limit"), `None` re-asserts the
    // global default (#2022).
    timeout_secs: Option<u64>,
    // #2036: the UI stream's cancel flag — the loop below races
    // `try_next` against it and fires `pg_cancel_backend` (the pg cancel
    // key) on a second pool connection. `None` = no cancel control.
    cancel: Option<Arc<AtomicBool>>,
    batch_size: Option<usize>,
    mut emit: impl FnMut(QueryEvent) -> ConnectionResult<()> + Send + 'static,
) -> ConnectionResult<()> {
    let sql = sql.trim();
    if sql.is_empty() {
        return Err(ConnectionError::invalid_config("sql is empty"));
    }

    let limit = limit.unwrap_or(DEFAULT_LIMIT);
    let batch_size = batch_size.unwrap_or(DEFAULT_BATCH).max(1);
    let started = Instant::now();

    let sql = sql.to_owned();
    let pool = pool.clone();
    runtime::block_on_handed_off(async move {
        let mut conn = pool
            .acquire()
            .await
            .map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))?;

        // #2039: apply the preference's statement budget for this query —
        // `"0"` disables `statement_timeout` (the UI's "No limit"). The
        // budget is ALWAYS re-sent (security review): `None` re-asserts the
        // global default, so a pooled connection can never carry a stale
        // override into a caller that passed `None`.
        let secs = timeout_secs.unwrap_or_else(|| super::query_timeout().as_secs());
        sqlx::query("SELECT set_config('statement_timeout', $1, false)")
            .bind(format!("{}", secs.saturating_mul(1_000)))
            .execute(&mut *conn)
            .await
            .map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))?;

        // #2281 R8: describe() runs a per-query NOT NULL round-trip on top
        // of the cached parse (get_nullable_for_columns); prepare() returns
        // the cached statement metadata directly — the grid only needs
        // column names and types, and a repeated SELECT no longer re-parses.
        // Freshness parity: the replaced describe() also read names/types
        // from this per-connection statement cache, so after DDL a repeated
        // identical query text keeps the cached metadata until the
        // connection recycles — same behaviour as before, minus the probe.
        let stmt = conn
            .prepare(AssertSqlSafe(sql.as_str()).into_sql_str())
            .await
            .map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))?;

        let columns = stmt.columns();
        if columns.is_empty() {
            let result = sqlx::query(AssertSqlSafe(sql.as_str()))
                .execute(&mut *conn)
                .await
                .map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))?;
            emit(QueryEvent::Done {
                row_count: 0,
                truncated: false,
                affected_rows: Some(result.rows_affected()),
                elapsed_ms: elapsed_ms(started),
            })?;
            return Ok(());
        }

        // Resolve decode strategy once per column (not per cell).
        let decoders: Vec<CellKind> = columns
            .iter()
            .map(|c| CellKind::from_type_info(c.type_info()))
            .collect();
        let names: Vec<String> = columns.iter().map(|c| c.name().to_owned()).collect();
        emit(QueryEvent::Columns { names })?;

        // #2036: `pg_cancel_backend` needs the running query's backend pid
        // — fetched once up front so the cancel branch can fire it from a
        // second pool connection while this one sits inside the stream.
        let backend_pid = match &cancel {
            Some(_) => sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
                .fetch_one(&mut *conn)
                .await
                .ok(),
            None => None,
        };

        let mut stream = sqlx::query(AssertSqlSafe(sql.as_str())).fetch(&mut *conn);
        // Cells are written straight into one JSON buffer per batch — no
        // intermediate Value tree, no per-row Vec (#2043).
        let mut buf = String::with_capacity(batch_size * 64);
        let mut row_in_batch = 0usize;
        let mut offset: u64 = 0;
        let mut row_count: u64 = 0;
        let mut truncated = false;
        let mut cancel_fired = false;

        loop {
            // #2036: race the row fetch against the cancel flag — the
            // cancelled statement surfaces as the driver's 57014 error.
            let row = if let Some(flag) = &cancel {
                tokio::select! {
                    r = stream.try_next() => r,
                    _ = super::wait_for_cancel(flag), if !cancel_fired => {
                        // Review round: the cancel is consumed only when
                        // the kill actually dispatches — a failed
                        // acquire/execute re-arms the retry on the next
                        // poll instead of failing open. `None` pid (the
                        // fetch failed) consumes the flag: retrying the
                        // fetch per poll would spin.
                        let sent = match backend_pid {
                            None => true,
                            Some(pid) => match pool.acquire().await {
                                Ok(mut cancel_conn) => {
                                    sqlx::query("SELECT pg_cancel_backend($1)")
                                        .bind(pid)
                                        .execute(&mut *cancel_conn)
                                        .await
                                        .is_ok()
                                }
                                Err(_) => false,
                            },
                        };
                        if sent {
                            cancel_fired = true;
                        } else {
                            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        }
                        continue;
                    }
                }
            } else {
                stream.try_next().await
            };
            let Some(row) =
                row.map_err(|e| ConnectionError::driver(DriverKind::Postgres, e.to_string()))?
            else {
                break;
            };
            // Check after fetch (the row is in hand): `truncated` means "a
            // (limit+1)th row exists" — exactly-`limit` rows stay untruncated (#2031).
            if row_count as usize >= limit {
                truncated = true;
                break;
            }
            if row_in_batch == 0 {
                buf.push('[');
            } else {
                buf.push(',');
            }
            buf.push('[');
            for (i, kind) in decoders.iter().enumerate() {
                if i > 0 {
                    buf.push(',');
                }
                write_pg_cell(&mut buf, &row, i, *kind);
            }
            buf.push(']');
            row_in_batch += 1;
            row_count += 1;
            if row_in_batch >= batch_size {
                buf.push(']');
                let ev = QueryEvent::Rows {
                    // #2706: from_string_unchecked — the buffer is written
                    // by the cell helpers below (escaper pinned against
                    // serde_json byte-for-byte), so the validity re-scan
                    // per batch bought nothing.
                    rows: unsafe { RawValue::from_string_unchecked(buf.clone()) },
                    offset,
                };
                offset += batch_size as u64;
                row_in_batch = 0;
                // #2724 #9: reuse the buffer — one exact-size clone for
                // the event instead of a 64 B/cell re-seed that grows
                // again over the next batch.
                buf.clear();
                emit(ev)?;
            }
        }

        if row_in_batch > 0 {
            buf.push(']');
            emit(QueryEvent::Rows {
                rows: RawValue::from_string(std::mem::take(&mut buf))
                    .expect("batch buffer is valid JSON"),
                offset,
            })?;
        }

        emit(QueryEvent::Done {
            row_count,
            truncated,
            affected_rows: None,
            elapsed_ms: elapsed_ms(started),
        })?;
        Ok(())
    })
}

#[derive(Clone, Copy, Debug)]
enum CellKind {
    Bool,
    Int2,
    Int4,
    Int8,
    Float4,
    Float8,
    Numeric,
    Money,
    Text,
    Json,
    Timestamptz,
    Timestamp,
    Date,
    Time,
    Timetz,
    Interval,
    Bytea,
    Uuid,
    Oid,
    Inet,
    Macaddr,
    Bit,
    Point,
    Line,
    Lseg,
    Box,
    Path,
    Polygon,
    Circle,
    Int4Range,
    Int8Range,
    NumRange,
    TsRange,
    TstzRange,
    DateRange,
    Int4Array,
    Int8Array,
    TextArray,
    UuidArray,
    BoolArray,
    JsonbArray,
    NumericArray,
    Unknown,
}

impl CellKind {
    fn from_type_info(info: &PgTypeInfo) -> Self {
        Self::from_name(info.name())
    }

    fn from_name(name: &str) -> Self {
        match name {
            "BOOL" => Self::Bool,
            "INT2" => Self::Int2,
            "INT4" => Self::Int4,
            "INT8" => Self::Int8,
            "FLOAT4" => Self::Float4,
            "FLOAT8" => Self::Float8,
            "NUMERIC" => Self::Numeric,
            "MONEY" => Self::Money,
            "TEXT" | "VARCHAR" | "CHAR" | "NAME" | "BPCHAR" | "CITEXT" | "XML" | "xml" => {
                Self::Text
            }
            "JSON" | "JSONB" => Self::Json,
            "TIMESTAMPTZ" => Self::Timestamptz,
            "TIMESTAMP" => Self::Timestamp,
            "DATE" => Self::Date,
            "TIME" => Self::Time,
            "TIMETZ" => Self::Timetz,
            "INTERVAL" => Self::Interval,
            "BYTEA" => Self::Bytea,
            "UUID" => Self::Uuid,
            "OID" => Self::Oid,
            "INET" | "CIDR" => Self::Inet,
            "MACADDR" => Self::Macaddr,
            // MACADDR8 (EUI-64) has no sqlx Decode in 0.8 — falls through to textish.
            "BIT" | "VARBIT" => Self::Bit,
            "POINT" => Self::Point,
            "LINE" => Self::Line,
            "LSEG" => Self::Lseg,
            "BOX" => Self::Box,
            "PATH" => Self::Path,
            "POLYGON" => Self::Polygon,
            "CIRCLE" => Self::Circle,
            "INT4RANGE" => Self::Int4Range,
            "INT8RANGE" => Self::Int8Range,
            "NUMRANGE" => Self::NumRange,
            "TSRANGE" => Self::TsRange,
            "TSTZRANGE" => Self::TstzRange,
            "DATERANGE" => Self::DateRange,
            "INT2[]" | "INT4[]" => Self::Int4Array,
            "INT8[]" => Self::Int8Array,
            "TEXT[]" | "VARCHAR[]" | "CHAR[]" | "NAME[]" | "BPCHAR[]" => Self::TextArray,
            "UUID[]" => Self::UuidArray,
            "BOOL[]" => Self::BoolArray,
            "JSON[]" | "JSONB[]" => Self::JsonbArray,
            "NUMERIC[]" => Self::NumericArray,
            _ => Self::Unknown,
        }
    }
}

/// Cell → JSON text written straight into the batch buffer (#2043);
/// `false` when nothing decoded — the caller runs the textish fallback.
fn write_pg_cell(out: &mut String, row: &PgRow, i: usize, kind: CellKind) -> bool {
    let Ok(raw) = row.try_get_raw(i) else {
        out.push_str("null");
        return true;
    };
    if raw.is_null() {
        out.push_str("null");
        return true;
    }
    if write_pg_cell_decoded(out, raw.clone(), kind) {
        return true;
    }
    let type_info = raw.type_info();
    write_textish_fallback(out, row, i, type_info.name())
}

/// Write one cell as JSON text; returns false when the kind could not
/// decode (the caller decides the fallback). Old shape: `Option<Value>`.
fn write_pg_cell_decoded(out: &mut String, raw: PgValueRef<'_>, kind: CellKind) -> bool {
    macro_rules! written_str {
        ($decoded:expr) => {
            $decoded.is_some_and(|s| {
                query::write_json_str(out, &s);
                true
            })
        };
    }
    match kind {
        CellKind::Bool => decode::<bool>(raw).is_some_and(|v| {
            out.push_str(if v { "true" } else { "false" });
            true
        }),
        CellKind::Int2 => decode::<i16>(raw).is_some_and(|v| {
            query::write_i64_json(out, i64::from(v));
            true
        }),
        CellKind::Int4 => decode::<i32>(raw).is_some_and(|v| {
            query::write_i64_json(out, i64::from(v));
            true
        }),
        CellKind::Int8 => decode::<i64>(raw).is_some_and(|v| {
            query::write_i64_json(out, v);
            true
        }),
        CellKind::Float4 => decode::<f32>(raw).is_some_and(|v| {
            query::write_f64_json(out, f64::from(v));
            true
        }),
        CellKind::Float8 => decode::<f64>(raw).is_some_and(|v| {
            query::write_f64_json(out, v);
            true
        }),
        // #2292 R12: decimal straight into the buffer — no temp String.
        CellKind::Numeric => decode::<rust_decimal::Decimal>(raw).is_some_and(|v| {
            query::write_display_json(out, &v.normalize());
            true
        }),
        CellKind::Money => decode::<PgMoney>(raw).is_some_and(|v| {
            query::write_display_json(out, &v.to_decimal(2).normalize());
            true
        }),
        // #2706: the text cell borrows (Decode<&str>) — the escaper
        // reads it straight, no per-cell owned String.
        CellKind::Text => decode::<&str>(raw).is_some_and(|v| {
            query::write_json_str(out, v);
            true
        }),
        CellKind::Json => decode::<serde_json::Value>(raw).is_some_and(|v| {
            query::write_value_json(out, &v);
            true
        }),
        // #2706 (#2292-R12 pattern): date/time cells write Display
        // straight into the buffer — no temp String per cell, and the
        // RFC3339/ISO shapes need no escaping (byte-identical wire).
        CellKind::Timestamptz => decode::<DateTime<Utc>>(raw).is_some_and(|v| {
            query::write_display_json(out, &v);
            true
        }),
        CellKind::Timestamp => decode::<NaiveDateTime>(raw).is_some_and(|v| {
            query::write_display_json(out, &v.format("%Y-%m-%dT%H:%M:%S%.f"));
            true
        }),
        CellKind::Date => decode::<NaiveDate>(raw).is_some_and(|v| {
            query::write_display_json(out, &v);
            true
        }),
        CellKind::Time => decode::<NaiveTime>(raw).is_some_and(|v| {
            query::write_display_json(out, &v);
            true
        }),
        CellKind::Timetz => written_str!(decode::<PgTimeTz<NaiveTime, FixedOffset>>(raw)
            .map(|v| format!("{}{}", v.time, v.offset))),
        CellKind::Interval => written_str!(decode::<PgInterval>(raw).map(|v| format_interval(&v))),
        CellKind::Bytea => decode::<Vec<u8>>(raw).is_some_and(|v| {
            query::write_hex0x(out, &v);
            true
        }),
        CellKind::Uuid => written_str!(decode::<uuid::Uuid>(raw).map(|v| v.to_string())),
        CellKind::Oid => decode::<Oid>(raw).is_some_and(|v| {
            query::write_i64_json(out, i64::from(v.0));
            true
        }),
        CellKind::Inet => written_str!(decode::<ipnetwork::IpNetwork>(raw).map(|v| v.to_string())),
        CellKind::Macaddr => {
            written_str!(decode::<mac_address::MacAddress>(raw).map(|v| v.to_string()))
        }
        CellKind::Bit => written_str!(decode::<bit_vec::BitVec>(raw).map(|v| {
            let mut s = String::with_capacity(v.len());
            for bit in v.iter() {
                s.push(if bit { '1' } else { '0' });
            }
            s
        })),
        CellKind::Point => {
            written_str!(decode::<PgPoint>(raw).map(|v| format!("({},{})", v.x, v.y)))
        }
        CellKind::Line => {
            written_str!(decode::<PgLine>(raw).map(|v| format!("{{{},{},{}}}", v.a, v.b, v.c)))
        }
        CellKind::Lseg => written_str!(decode::<PgLSeg>(raw)
            .map(|v| { format!("[({},{}),({},{})]", v.start_x, v.start_y, v.end_x, v.end_y) })),
        CellKind::Box => written_str!(decode::<PgBox>(raw).map(|v| {
            format!(
                "({},{}),({},{})",
                v.upper_right_x, v.upper_right_y, v.lower_left_x, v.lower_left_y
            )
        })),
        CellKind::Path => written_str!(decode::<PgPath>(raw).map(|v| {
            let body = format_points(&v.points);
            if v.closed {
                format!("({body})")
            } else {
                format!("[{body}]")
            }
        })),
        CellKind::Polygon => {
            written_str!(
                decode::<PgPolygon>(raw).map(|v| format!("(({}))", format_points(&v.points)))
            )
        }
        CellKind::Circle => written_str!(
            decode::<PgCircle>(raw).map(|v| format!("<({},{}),{}>", v.x, v.y, v.radius))
        ),
        CellKind::Int4Range => written_str!(decode::<PgRange<i32>>(raw).map(|v| v.to_string())),
        CellKind::Int8Range => written_str!(decode::<PgRange<i64>>(raw).map(|v| v.to_string())),
        CellKind::NumRange => {
            written_str!(decode::<PgRange<rust_decimal::Decimal>>(raw).map(|v| v.to_string()))
        }
        CellKind::TsRange => {
            written_str!(decode::<PgRange<NaiveDateTime>>(raw).map(|v| v.to_string()))
        }
        CellKind::TstzRange => {
            written_str!(decode::<PgRange<DateTime<Utc>>>(raw).map(|v| v.to_string()))
        }
        CellKind::DateRange => {
            written_str!(decode::<PgRange<NaiveDate>>(raw).map(|v| v.to_string()))
        }
        CellKind::Int4Array => decode::<Vec<i32>>(raw).is_some_and(|v| {
            query::write_json_array(out, &v, |out, n| query::write_i64_json(out, i64::from(*n)));
            true
        }),
        CellKind::Int8Array => decode::<Vec<i64>>(raw).is_some_and(|v| {
            query::write_json_array(out, &v, |out, n| query::write_i64_json(out, *n));
            true
        }),
        CellKind::TextArray => decode::<Vec<String>>(raw).is_some_and(|v| {
            query::write_json_array(out, &v, |out, s| query::write_json_str(out, s));
            true
        }),
        CellKind::UuidArray => decode::<Vec<uuid::Uuid>>(raw).is_some_and(|v| {
            query::write_json_array(out, &v, |out, u| query::write_json_str(out, &u.to_string()));
            true
        }),
        CellKind::BoolArray => decode::<Vec<bool>>(raw).is_some_and(|v| {
            query::write_json_array(out, &v, |out, b| {
                out.push_str(if *b { "true" } else { "false" })
            });
            true
        }),
        CellKind::JsonbArray => decode::<Vec<serde_json::Value>>(raw).is_some_and(|v| {
            query::write_json_array(out, &v, query::write_value_json);
            true
        }),
        CellKind::NumericArray => decode::<Vec<rust_decimal::Decimal>>(raw).is_some_and(|v| {
            query::write_json_array(out, &v, |out, n| {
                query::write_json_str(out, &n.normalize().to_string())
            });
            true
        }),
        CellKind::Unknown => false,
    }
}

fn decode<'r, T>(raw: PgValueRef<'r>) -> Option<T>
where
    T: Decode<'r, sqlx::Postgres>,
{
    T::decode(raw).ok()
}

fn write_textish_fallback(out: &mut String, row: &PgRow, i: usize, type_name: &str) -> bool {
    // #2706: borrow the text cell first — the owned String was a copy
    // the escaper immediately re-copied.
    if let Ok(v) = row.try_get::<&str, _>(i) {
        query::write_json_str(out, v);
        return true;
    }
    if let Ok(raw) = row.try_get_raw(i) {
        if let Ok(s) = raw_as_utf8(raw) {
            query::write_json_str(out, &s);
            return true;
        }
    }
    if let Ok(v) = row.try_get::<Vec<u8>, _>(i) {
        query::write_hex0x(out, &v);
        return true;
    }
    query::write_json_str(out, &format!("<{type_name}>"));
    true
}

fn raw_as_utf8(raw: PgValueRef<'_>) -> Result<String, ()> {
    match raw.format() {
        PgValueFormat::Text => raw.as_str().map(|s| s.to_owned()).map_err(|_| ()),
        PgValueFormat::Binary => {
            let bytes = raw.as_bytes().map_err(|_| ())?;
            std::str::from_utf8(bytes)
                .map(|s| s.to_owned())
                .map_err(|_| ())
        }
    }
}

fn format_points(points: &[PgPoint]) -> String {
    let mut out = String::with_capacity(points.len().saturating_mul(16));
    for (i, p) in points.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        use std::fmt::Write;
        let _ = write!(out, "({},{})", p.x, p.y);
    }
    out
}

fn format_interval(v: &PgInterval) -> String {
    let secs = v.microseconds / 1_000_000;
    let micros = (v.microseconds % 1_000_000).abs();
    if micros == 0 {
        format!("{} mon {} days {} seconds", v.months, v.days, secs)
    } else {
        format!(
            "{} mon {} days {}.{:06} seconds",
            v.months, v.days, secs, micros
        )
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::query;
    use crate::connection::manager::ConnectionSession;
    use crate::connection::postgres::{open_postgres, PostgresConnectParams};
    use crate::connection::query::QueryEvent;

    /// Parse a Rows batch back into the old Value shape for assertions.
    fn rows_of(e: &QueryEvent) -> Vec<Vec<serde_json::Value>> {
        match e {
            QueryEvent::Rows { rows, .. } => serde_json::from_str(rows.get()).unwrap(),
            _ => Vec::new(),
        }
    }

    fn live_params() -> Option<PostgresConnectParams> {
        if std::env::var_os("QUERYA_SKIP_PG").is_some() {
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
        Some(PostgresConnectParams {
            host,
            port,
            database,
            user,
            password: Some(password),
            id: None,
            ssl_mode: None,
        })
    }

    #[test]
    fn live_postgres_streams_shop_customers() {
        let Some(params) = live_params() else {
            eprintln!("skip postgres live test (QUERYA_SKIP_PG)");
            return;
        };
        let session = match open_postgres(params) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip postgres live test: {e}");
                return;
            }
        };

        // #2267: the stream is handed to the querya runtime, so the
        // closure is owned + Send — the events travel through the mutex.
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&events);
        session
            .execute_streaming(
                "SELECT id, name FROM shop.customers ORDER BY id LIMIT 5",
                Some(5),
                None,
                None,
                move |ev| {
                    sink.lock().expect("events mutex").push(ev);
                    Ok(())
                },
            )
            .expect("stream");
        let events = events.lock().expect("events mutex");

        assert!(matches!(events.first(), Some(QueryEvent::Columns { .. })));
        assert!(matches!(
            events.last(),
            Some(QueryEvent::Done {
                row_count: 5,
                truncated: false,
                ..
            })
        ));
        let rows: usize = events
            .iter()
            .filter_map(|e| match e {
                QueryEvent::Rows { .. } => Some(rows_of(e).len()),
                _ => None,
            })
            .sum();
        assert_eq!(rows, 5);

        let first_id = events.iter().find_map(|e| match e {
            QueryEvent::Rows { .. } => rows_of(e).first().and_then(|r| r.first()).cloned(),
            _ => None,
        });
        match first_id {
            Some(serde_json::Value::Number(n)) => assert!(n.as_i64().is_some()),
            other => panic!("expected numeric id, got {other:?}"),
        }

        session.disconnect().unwrap();
    }

    /// #2109: a data path routes a db-scoped query through
    /// `execute_streaming_in` — the stream runs on the sibling pool of a
    /// database the session did NOT connect with (the CI seed's
    /// `analytics`/`metrics` next to `querya`).
    #[test]
    fn live_postgres_streams_sibling_database() {
        let Some(params) = live_params() else {
            return;
        };
        let session = match open_postgres(params) {
            Ok(s) => s,
            Err(_) => return,
        };
        if session.database() == "analytics" {
            // The connected database IS the target — nothing to prove.
            session.disconnect().ok();
            return;
        }
        // #2267: owned + Send closure — the events travel through the mutex.
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&events);
        session
            .execute_streaming_in(
                "analytics",
                "SELECT count(*) AS n FROM metrics.daily_sales",
                Some(1),
                None,
                None,
                move |ev| {
                    sink.lock().expect("events mutex").push(ev);
                    Ok(())
                },
            )
            .expect("sibling-database stream");
        let events = events.lock().expect("events mutex");
        assert!(matches!(events.first(), Some(QueryEvent::Columns { .. })));
        let n = events.iter().find_map(|e| match e {
            QueryEvent::Rows { .. } => rows_of(e).first().and_then(|r| r.first().cloned()),
            _ => None,
        });
        assert!(
            matches!(n, Some(serde_json::Value::Number(_))),
            "expected a numeric count from analytics.metrics.daily_sales, got {n:?}"
        );
        session.disconnect().unwrap();
    }

    #[test]
    fn live_postgres_decodes_numeric_not_placeholder() {
        let Some(params) = live_params() else {
            return;
        };
        let session = match open_postgres(params) {
            Ok(s) => s,
            Err(_) => return,
        };
        // #2267: owned + Send closure — the events travel through the mutex.
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&events);
        session
            .execute_streaming(
                "SELECT id, total, discount FROM shop.orders ORDER BY id LIMIT 3",
                Some(3),
                None,
                None,
                move |ev| {
                    sink.lock().expect("events mutex").push(ev);
                    Ok(())
                },
            )
            .expect("stream");
        let events = events.lock().expect("events mutex");
        let row = events.iter().find_map(|e| match e {
            QueryEvent::Rows { .. } => rows_of(e).first().cloned(),
            _ => None,
        });
        let Some(cells) = row else {
            panic!("no rows");
        };
        assert!(
            matches!(cells[0], serde_json::Value::Number(_)),
            "id INT4: {cells:?}"
        );
        assert!(
            matches!(&cells[1], serde_json::Value::String(s) if !s.starts_with('<')),
            "total NUMERIC: {cells:?}"
        );
        session.disconnect().unwrap();
    }

    #[test]
    fn live_postgres_decodes_text_array_tags() {
        let Some(params) = live_params() else {
            return;
        };
        let session = match open_postgres(params) {
            Ok(s) => s,
            Err(_) => return,
        };
        // #2267: owned + Send closure — the events travel through the mutex.
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&events);
        session
            .execute_streaming(
                "SELECT tags FROM shop.products WHERE tags IS NOT NULL LIMIT 1",
                Some(1),
                None,
                None,
                move |ev| {
                    sink.lock().expect("events mutex").push(ev);
                    Ok(())
                },
            )
            .expect("stream");
        let events = events.lock().expect("events mutex");
        let cell = events.iter().find_map(|e| match e {
            QueryEvent::Rows { .. } => rows_of(e).first().and_then(|r| r.first()).cloned(),
            _ => None,
        });
        match cell {
            Some(serde_json::Value::Array(items)) => {
                assert!(!items.is_empty());
                assert!(items.iter().all(|v| v.is_string()));
            }
            other => panic!("expected TEXT[] as JSON array, got {other:?}"),
        }
        session.disconnect().unwrap();
    }

    #[test]
    fn live_postgres_showcase_has_no_angle_placeholders() {
        let Some(params) = live_params() else {
            return;
        };
        let session = match open_postgres(params) {
            Ok(s) => s,
            Err(_) => return,
        };
        let tables = [
            "all_numerics",
            "all_datetime",
            "all_identifiers_and_network",
            "all_binary_and_bits",
            "all_geometric",
            "all_ranges",
            "all_arrays",
            "all_strings",
            "all_json_xml",
        ];
        let mut placeholders = Vec::new();
        for table in tables {
            let sql = format!("SELECT * FROM types_showcase.{table} LIMIT 1");
            // #2267: owned + Send closure — the events travel through the mutex.
            let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let sink = std::sync::Arc::clone(&events);
            if session
                .execute_streaming(&sql, Some(1), None, None, move |ev| {
                    sink.lock().expect("events mutex").push(ev);
                    Ok(())
                })
                .is_err()
            {
                continue;
            }
            let events = events.lock().expect("events mutex");
            let cols = events.iter().find_map(|e| match e {
                QueryEvent::Columns { names } => Some(names.clone()),
                _ => None,
            });
            let row = events.iter().find_map(|e| match e {
                QueryEvent::Rows { .. } => rows_of(e).first().cloned(),
                _ => None,
            });
            let (Some(cols), Some(cells)) = (cols, row) else {
                continue;
            };
            for (name, cell) in cols.iter().zip(cells.iter()) {
                // Multiranges are still unsupported — allow only those.
                if name.contains("multirange") {
                    continue;
                }
                if let serde_json::Value::String(s) = cell {
                    if s.starts_with('<') && s.ends_with('>') && !s.contains('(') {
                        // geometric circle uses <(x,y),r> — not a type placeholder
                        if s.chars().nth(1).is_some_and(|c| c.is_ascii_uppercase())
                            || s.chars().nth(1) == Some('_')
                            || name.contains("multirange")
                        {
                            placeholders.push(format!("{table}.{name}={s}"));
                        }
                    }
                }
            }
        }
        session.disconnect().ok();
        assert!(
            placeholders.is_empty(),
            "unexpected type placeholders:\n{}",
            placeholders.join("\n")
        );
    }

    #[test]
    fn live_postgres_dml_reports_affected() {
        let Some(params) = live_params() else {
            return;
        };
        let session = match open_postgres(params) {
            Ok(s) => s,
            Err(_) => return,
        };
        // #2267: owned + Send closure — the events travel through the mutex.
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&events);
        session
            .execute_streaming(
                "UPDATE shop.customers SET name = name WHERE id = -1",
                None,
                None,
                None,
                move |ev| {
                    sink.lock().expect("events mutex").push(ev);
                    Ok(())
                },
            )
            .expect("dml");
        let events = events.lock().expect("events mutex");
        assert!(matches!(
            events.last(),
            Some(QueryEvent::Done {
                affected_rows: Some(0),
                ..
            })
        ));
        session.disconnect().unwrap();
    }

    #[test]
    fn big_integers_go_as_strings() {
        let mut s = String::new();
        query::write_i64_json(&mut s, 42);
        assert_eq!(s, "42");
        s.clear();
        query::write_i64_json(&mut s, 9007199254740991);
        assert_eq!(s, "9007199254740991");
        s.clear();
        query::write_i64_json(&mut s, 9007199254740993);
        assert_eq!(s, "\"9007199254740993\"");
        s.clear();
        query::write_i64_json(&mut s, i64::MIN);
        assert_eq!(s, "\"-9223372036854775808\"");
    }
}

#[cfg(test)]
mod timeout_tests {
    use crate::connection::postgres::{open_postgres, PostgresConnectParams};

    /// `statement_timeout` from #2022 must cancel a heavy query server-side.
    /// Gated on a live Postgres like the other live tests.
    // A 1000-row recursive CTE cross-joined four times (10^12 combinations)
    // — slower than any budget, and the recursion stays under MySQL's
    // default `cte_max_recursion_depth` (1000) should this twin ever run
    // against MySQL. The 3M-deep version was borderline: a fast runner could
    // finish it inside the 1 s budget and the test would assert a timeout
    // that never fired (#2362 review — the same fix the MySQL twin got).
    const HEAVY_CTE: &str = "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000) SELECT count(*) FROM cnt a, cnt b, cnt c, cnt d";

    fn live_params() -> Option<PostgresConnectParams> {
        if std::env::var_os("QUERYA_SKIP_PG").is_some() {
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
        Some(PostgresConnectParams {
            host,
            port,
            database,
            user,
            password: Some(password),
            id: None,
            ssl_mode: None,
        })
    }

    #[test]
    fn live_postgres_statement_timeout_fires() {
        let Some(params) = live_params() else {
            eprintln!("skip postgres timeout test (QUERYA_SKIP_PG)");
            return;
        };
        // The budget is captured when the pool's after_connect runs, so the
        // env knob must be set BEFORE opening (#2022); the guard keeps it
        // from racing the parallel timeout tests.
        let outcome: Option<Result<(), crate::connection::ConnectionError>> =
            crate::connection::with_query_timeout_env("1", || match open_postgres(params) {
                Ok(s) => Some(s.execute_streaming(HEAVY_CTE, None, None, None, |_| Ok(()))),
                Err(e) => {
                    eprintln!("skip postgres timeout test: {e}");
                    None
                }
            });
        let Some(result) = outcome else { return };
        let err = match result {
            Ok(()) => panic!("expected the CTE to exceed the 1s budget"),
            Err(e) => e,
        };
        let msg = err.to_string().to_lowercase();
        assert!(msg.contains("timeout"), "unexpected error: {msg}");
    }

    /// #2036: a mid-stream cancel fires the pg cancel key — the heavy CTE
    /// dies with the driver's cancellation error instead of running out.
    #[test]
    fn live_postgres_cancel_interrupts_heavy_query() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use std::time::Duration;
        let Some(params) = live_params() else {
            eprintln!("skip postgres cancel test (QUERYA_SKIP_PG)");
            return;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        let setter = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            flag.store(true, Ordering::SeqCst);
        });
        let opened = match open_postgres(params) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip postgres cancel test: {e}");
                return;
            }
        };
        // The default 30 s budget is far out — the 400 ms cancel wins.
        let result = opened.execute_streaming(HEAVY_CTE, None, None, Some(cancel), |_| Ok(()));
        setter.join().unwrap();
        let err = match result {
            Ok(()) => panic!("expected the cancel to interrupt the CTE"),
            Err(e) => e,
        };
        let msg = err.to_string().to_lowercase();
        assert!(msg.contains("cancel"), "unexpected error: {msg}");
    }
}
