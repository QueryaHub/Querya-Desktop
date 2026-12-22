//! MySQL execute + batched row streaming (sqlx).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::mysql::MySqlPool;
use super::query::{self, QueryEvent};
use super::runtime;
use chrono::{NaiveDate, NaiveDateTime, NaiveTime};
use futures_util::TryStreamExt;
use rust_decimal::Decimal;
use serde_json::value::RawValue;
use sqlx::mysql::{MySqlRow, MySqlTypeInfo, MySqlValueRef};
use sqlx::{
    AssertSqlSafe, Column, Decode, Executor, Row, SqlSafeStr, Statement, TypeInfo, ValueRef,
};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;

const DEFAULT_BATCH: usize = 256;
const DEFAULT_LIMIT: usize = 5_000;

/// Run SQL and emit column / row-batch / done events.
/// Run SQL and emit column / row-batch / done events.
///
/// `emit` is `Send + 'static` because the stream is handed to the querya
/// runtime (#2267) — see the postgres_query twin for the full rationale.
pub fn execute_streaming(
    pool: &MySqlPool,
    sql: &str,
    limit: Option<usize>,
    // #2039: the per-driver statement budget from the frontend preference
    // — `Some(secs)` overrides the session's `max_execution_time` for this
    // query, `Some(0)` disables it ("No limit"), `None` re-asserts the
    // global default (#2022).
    timeout_secs: Option<u64>,
    // #2036: the UI stream's cancel flag — the loop below races
    // `try_next` against it and fires `KILL QUERY` (the mysql kill) on a
    // second pool connection. `None` = no cancel control.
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
            .map_err(|e| ConnectionError::driver(DriverKind::Mysql, e.to_string()))?;

        // #2039: apply the preference's budget for this query — `0` ms
        // disables `max_execution_time` (the UI's "No limit"). The budget
        // is ALWAYS re-sent (security review): `None` re-asserts the global
        // default, so a pooled connection cannot carry a stale override
        // into a caller that passed `None`.
        let secs = timeout_secs.unwrap_or_else(|| super::query_timeout().as_secs());
        sqlx::query(AssertSqlSafe(format!(
            "SET SESSION max_execution_time = {}",
            secs.saturating_mul(1_000)
        )))
        .execute(&mut *conn)
        .await
        .map_err(|e| ConnectionError::driver(DriverKind::Mysql, e.to_string()))?;

        // #2281 R8: the cached statement's metadata replaces the describe
        // round-trip — a repeated SELECT no longer re-parses. Freshness
        // parity: the replaced describe() also read names/types from this
        // per-connection statement cache, so after DDL a repeated identical
        // query text keeps the cached metadata until the connection
        // recycles — same behaviour as before.
        let stmt = conn
            .prepare(AssertSqlSafe(sql.as_str()).into_sql_str())
            .await
            .map_err(|e| ConnectionError::driver(DriverKind::Mysql, e.to_string()))?;

        let columns = stmt.columns();
        if columns.is_empty() {
            let result = sqlx::query(AssertSqlSafe(sql.as_str()))
                .execute(&mut *conn)
                .await
                .map_err(|e| ConnectionError::driver(DriverKind::Mysql, e.to_string()))?;
            emit(QueryEvent::Done {
                row_count: 0,
                truncated: false,
                affected_rows: Some(result.rows_affected()),
                elapsed_ms: elapsed_ms(started),
            })?;
            return Ok(());
        }

        let decoders: Vec<CellKind> = columns
            .iter()
            .map(|c| CellKind::from_type_info(c.type_info()))
            .collect();
        let names: Vec<String> = columns.iter().map(|c| c.name().to_owned()).collect();
        emit(QueryEvent::Columns { names })?;

        // #2036: `KILL QUERY` needs the connection's thread id — fetched
        // once up front so the cancel branch can fire it from a second
        // pool connection while this one sits inside the stream.
        let conn_id = match &cancel {
            Some(_) => sqlx::query_scalar::<_, u32>("SELECT connection_id()")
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
            // killed statement surfaces as MySQL's 1317 error.
            let row = if let Some(flag) = &cancel {
                tokio::select! {
                    r = stream.try_next() => r,
                    _ = super::wait_for_cancel(flag), if !cancel_fired => {
                        // Review round: the cancel is consumed only when
                        // the kill actually dispatches — a failed
                        // acquire/execute re-arms the retry on the next
                        // poll instead of failing open. `None` id (the
                        // fetch failed) consumes the flag: retrying the
                        // fetch per poll would spin.
                        let sent = match conn_id {
                            None => true,
                            Some(cid) => match pool.acquire().await {
                                Ok(mut cancel_conn) => {
                                    sqlx::query(AssertSqlSafe(format!("KILL QUERY {cid}")))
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
                row.map_err(|e| ConnectionError::driver(DriverKind::Mysql, e.to_string()))?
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
                write_mysql_cell(&mut buf, &row, i, *kind);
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
    I64,
    U64,
    F64,
    Decimal,
    Text,
    Bytes,
    Date,
    Time,
    DateTime,
    Json,
    Unknown,
}

impl CellKind {
    fn from_type_info(info: &MySqlTypeInfo) -> Self {
        let name = info.name();
        match name {
            // sqlx-mysql names BOOLEAN only for TINYINT(1); a plain
            // TINYINT counter (0..255) must stay a number (#2455).
            "BOOLEAN" | "BOOL" => Self::Bool,
            "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "INTEGER" | "BIGINT" | "YEAR" => {
                Self::I64
            }
            "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED" | "INT UNSIGNED"
            | "INTEGER UNSIGNED" | "BIGINT UNSIGNED" => Self::U64,
            "FLOAT" | "DOUBLE" | "REAL" => Self::F64,
            "DECIMAL" | "NUMERIC" | "NEWDECIMAL" => Self::Decimal,
            "CHAR" | "VARCHAR" | "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT" | "ENUM"
            | "SET" => Self::Text,
            "BINARY" | "VARBINARY" | "TINYBLOB" | "BLOB" | "MEDIUMBLOB" | "LONGBLOB" | "BIT" => {
                Self::Bytes
            }
            "DATE" => Self::Date,
            "TIME" => Self::Time,
            "DATETIME" | "TIMESTAMP" => Self::DateTime,
            "JSON" => Self::Json,
            _ => Self::Unknown,
        }
    }
}

/// Cell → JSON text written straight into the batch buffer (#2043);
/// undecodable cells stay `null` like the old `unwrap_or(Value::Null)`.
fn write_mysql_cell(out: &mut String, row: &MySqlRow, i: usize, kind: CellKind) {
    let Ok(raw) = row.try_get_raw(i) else {
        out.push_str("null");
        return;
    };
    if raw.is_null() {
        out.push_str("null");
        return;
    }
    if !write_mysql_cell_decoded(out, raw.clone(), kind) {
        out.push_str("null");
    }
}

fn write_mysql_cell_decoded(out: &mut String, raw: MySqlValueRef<'_>, kind: CellKind) -> bool {
    match kind {
        CellKind::Bool => decode::<i8>(raw.clone())
            .or_else(|| decode::<bool>(raw).map(i8::from))
            .is_some_and(|v| {
                out.push_str(if v != 0 { "true" } else { "false" });
                true
            }),
        CellKind::I64 => decode::<i64>(raw.clone())
            .or_else(|| decode::<i32>(raw.clone()).map(i64::from))
            .or_else(|| decode::<i16>(raw).map(i64::from))
            .is_some_and(|v| {
                query::write_i64_json(out, v);
                true
            }),
        CellKind::U64 => decode::<u64>(raw.clone())
            .or_else(|| decode::<u32>(raw).map(u64::from))
            .is_some_and(|v| {
                query::write_u64_json(out, v);
                true
            }),
        CellKind::F64 => decode::<f64>(raw.clone())
            .or_else(|| decode::<f32>(raw).map(f64::from))
            .is_some_and(|v| {
                // from_f64 rejection (NaN/inf) → null, old behaviour.
                query::write_f64_json(out, v);
                true
            }),
        // #2292 R12: decimal straight into the buffer — no temp String.
        CellKind::Decimal => decode::<Decimal>(raw).is_some_and(|v| {
            query::write_display_json(out, &v.normalize());
            true
        }),
        // #2706: the text cell borrows (Decode<&str>) — the escaper
        // reads it straight, no per-cell owned String.
        CellKind::Text => decode::<&str>(raw).is_some_and(|v| {
            query::write_json_str(out, v);
            true
        }),
        CellKind::Bytes => decode::<Vec<u8>>(raw).is_some_and(|v| {
            query::write_hex0x(out, &v);
            true
        }),
        // #2706 (#2292-R12 pattern): date/time cells write Display
        // straight into the buffer — no temp String per cell.
        CellKind::Date => decode::<NaiveDate>(raw).is_some_and(|v| {
            query::write_display_json(out, &v);
            true
        }),
        CellKind::Time => decode::<NaiveTime>(raw).is_some_and(|v| {
            query::write_display_json(out, &v);
            true
        }),
        CellKind::DateTime => decode::<NaiveDateTime>(raw).is_some_and(|v| {
            query::write_display_json(out, &v.format("%Y-%m-%dT%H:%M:%S%.f"));
            true
        }),
        CellKind::Json => {
            if let Some(v) = decode::<serde_json::Value>(raw.clone()) {
                query::write_value_json(out, &v);
                return true;
            }
            decode::<String>(raw).is_some_and(|s| {
                serde_json::from_str::<serde_json::Value>(&s).is_ok_and(|v| {
                    query::write_value_json(out, &v);
                    true
                })
            })
        }
        CellKind::Unknown => {
            if let Some(s) = decode::<String>(raw.clone()) {
                query::write_json_str(out, &s);
                return true;
            }
            decode::<Vec<u8>>(raw).is_some_and(|v| {
                query::write_hex0x(out, &v);
                true
            })
        }
    }
}

fn decode<'r, T>(raw: MySqlValueRef<'r>) -> Option<T>
where
    T: Decode<'r, sqlx::MySql>,
{
    T::decode(raw).ok()
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::super::query::{write_i64_json, write_u64_json};
    use crate::connection::manager::ConnectionSession;
    use crate::connection::mysql::{open_mysql, MysqlConnectParams};
    use crate::connection::query::QueryEvent;

    fn live_params() -> Option<MysqlConnectParams> {
        if std::env::var_os("QUERYA_SKIP_MYSQL").is_some() {
            return None;
        }
        let host = std::env::var("QUERYA_MYSQL_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port: u16 = std::env::var("QUERYA_MYSQL_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(3306);
        let database = std::env::var("QUERYA_MYSQL_DB").unwrap_or_else(|_| "querya".into());
        let user = std::env::var("QUERYA_MYSQL_USER").unwrap_or_else(|_| "querya".into());
        let password = std::env::var("QUERYA_MYSQL_PASSWORD").unwrap_or_else(|_| "querya".into());
        Some(MysqlConnectParams {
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
    fn live_mysql_streams_select_one() {
        let Some(params) = live_params() else {
            eprintln!("skip mysql live test (QUERYA_SKIP_MYSQL)");
            return;
        };
        let session = match open_mysql(params) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip mysql live test: {e}");
                return;
            }
        };

        // #2267: the stream is handed to the querya runtime, so the
        // closure is owned + Send — the events travel through the mutex.
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&events);
        session
            .execute_streaming(
                "SELECT 1 AS n, 'ok' AS label",
                Some(10),
                None,
                None,
                move |ev| {
                    sink.lock().expect("events mutex").push(ev);
                    Ok(())
                },
            )
            .expect("stream");
        let events = events.lock().expect("events mutex");

        assert!(
            events
                .iter()
                .any(|e| matches!(e, QueryEvent::Columns { .. })),
            "expected Columns"
        );
        assert!(
            events.iter().any(|e| matches!(e, QueryEvent::Rows { .. })),
            "expected Rows"
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, QueryEvent::Done { row_count: 1, .. })),
            "expected Done row_count=1"
        );
        session.disconnect().ok();
    }

    /// #2455: a plain TINYINT column (sqlx reports "TINYINT") must render
    /// numbers, not booleans — only TINYINT(1)/BOOLEAN/BOOL are true/false.
    #[test]
    fn live_mysql_tinyint_renders_numbers() {
        let Some(params) = live_params() else {
            eprintln!("skip mysql tinyint test (QUERYA_SKIP_MYSQL)");
            return;
        };
        let session = match open_mysql(params) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip mysql tinyint test: {e}");
                return;
            }
        };
        let run = |sql: &str| -> String {
            let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let sink = std::sync::Arc::clone(&events);
            session
                .execute_streaming(sql, Some(10), None, None, move |ev| {
                    sink.lock().expect("events mutex").push(ev);
                    Ok(())
                })
                .expect("stream");
            let events = events.lock().expect("events mutex");
            events
                .iter()
                .find_map(|e| match e {
                    QueryEvent::Rows { rows, .. } => Some(rows.get().to_string()),
                    _ => None,
                })
                .unwrap_or_default()
        };
        run("DROP TABLE IF EXISTS tinyint_probe");
        run("CREATE TABLE tinyint_probe (n TINYINT, b BOOLEAN)");
        run("INSERT INTO tinyint_probe VALUES (42, 1), (0, 0), (1, 1)");
        let rows = run("SELECT n, b FROM tinyint_probe");
        run("DROP TABLE tinyint_probe");
        assert!(
            rows.contains("42"),
            "plain TINYINT must render the number 42, got: {rows}"
        );
        assert!(
            rows.contains("[42,true]"),
            "BOOLEAN (TINYINT(1)) must stay true/false, got: {rows}"
        );
        assert!(
            rows.contains("[0,false]"),
            "BOOLEAN false must render false, got: {rows}"
        );
        session.disconnect().ok();
    }

    #[test]
    fn big_integers_go_as_strings() {
        let mut s = String::new();
        write_i64_json(&mut s, -1);
        assert_eq!(s, "-1");
        s.clear();
        write_i64_json(&mut s, 9007199254740993);
        assert_eq!(s, "\"9007199254740993\"");
        s.clear();
        write_u64_json(&mut s, 9007199254740992);
        assert_eq!(s, "\"9007199254740992\"");
        s.clear();
        write_u64_json(&mut s, u64::MAX);
        assert_eq!(s, "\"18446744073709551615\"");
        s.clear();
        write_u64_json(&mut s, 7);
        assert_eq!(s, "7");
    }
}

#[cfg(test)]
mod timeout_tests {
    use crate::connection::mysql::{open_mysql, MysqlConnectParams};

    /// `SET SESSION max_execution_time` from #2022 must cancel a heavy
    /// SELECT server-side. Gated on a live MySQL like the other live tests.
    ///
    /// A 1000-row recursive CTE cross-joined four times (10^12 combinations)
    /// — slower than any budget, and the recursion stays under MySQL's
    /// default `cte_max_recursion_depth` (1000). The 3M-deep version aborted
    /// at 1001 iterations (error 3636) before the 1 s budget could fire —
    /// PG has no default depth cap, which is why its copy stays deep
    /// (#2362 CI: the first live-MySQL run caught this).
    const HEAVY_CTE: &str = "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000) SELECT count(*) FROM cnt a, cnt b, cnt c, cnt d";

    fn live_params() -> Option<MysqlConnectParams> {
        if std::env::var_os("QUERYA_SKIP_MYSQL").is_some() {
            return None;
        }
        let host = std::env::var("QUERYA_MYSQL_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port: u16 = std::env::var("QUERYA_MYSQL_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(3306);
        let database = std::env::var("QUERYA_MYSQL_DB").unwrap_or_else(|_| "querya".into());
        let user = std::env::var("QUERYA_MYSQL_USER").unwrap_or_else(|_| "querya".into());
        let password = std::env::var("QUERYA_MYSQL_PASSWORD").unwrap_or_else(|_| "querya".into());
        Some(MysqlConnectParams {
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
    fn live_mysql_statement_timeout_fires() {
        let Some(params) = live_params() else {
            eprintln!("skip mysql timeout test (QUERYA_SKIP_MYSQL)");
            return;
        };
        // The budget is captured when the pool's after_connect runs, so the
        // env knob must be set BEFORE opening (#2022); the guard keeps it
        // from racing the parallel timeout tests.
        let outcome: Option<Result<(), crate::connection::ConnectionError>> =
            crate::connection::with_query_timeout_env("1", || match open_mysql(params) {
                Ok(s) => Some(s.execute_streaming(HEAVY_CTE, None, None, None, |_| Ok(()))),
                Err(e) => {
                    eprintln!("skip mysql timeout test: {e}");
                    None
                }
            });
        let Some(result) = outcome else { return };
        let err = match result {
            Ok(()) => panic!("expected the CTE to exceed the 1s budget"),
            Err(e) => e,
        };
        let msg = err.to_string().to_lowercase();
        assert!(
            msg.contains("exceeded") || msg.contains("timeout"),
            "unexpected error: {msg}"
        );
    }

    /// #2036: a mid-stream cancel fires `KILL QUERY` — the heavy SELECT
    /// dies with MySQL's interruption error instead of running out.
    #[test]
    fn live_mysql_cancel_interrupts_heavy_query() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use std::time::Duration;
        let Some(params) = live_params() else {
            eprintln!("skip mysql cancel test (QUERYA_SKIP_MYSQL)");
            return;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        let setter = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            flag.store(true, Ordering::SeqCst);
        });
        let opened = match open_mysql(params) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("skip mysql cancel test: {e}");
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
        assert!(
            msg.contains("interrupt") || msg.contains("kill"),
            "unexpected error: {msg}"
        );
    }
}
