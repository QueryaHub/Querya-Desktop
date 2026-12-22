//! SQLite execute + batched row streaming (rusqlite).

use super::error::{ConnectionError, ConnectionResult};
use super::query::{self, QueryEvent};
use rusqlite::{types::ValueRef, Connection, Error, Statement};
use serde_json::value::RawValue;
use std::time::Instant;

const DEFAULT_BATCH: usize = 256;
const DEFAULT_LIMIT: usize = 5_000;

/// Run SQL and emit column / row-batch / done events. Does not buffer the full grid.
pub fn execute_streaming(
    conn: &Connection,
    sql: &str,
    limit: Option<usize>,
    batch_size: Option<usize>,
    mut emit: impl FnMut(QueryEvent) -> ConnectionResult<()>,
) -> ConnectionResult<()> {
    let sql = sql.trim();
    if sql.is_empty() {
        return Err(ConnectionError::invalid_config("sql is empty"));
    }

    let limit = limit.unwrap_or(DEFAULT_LIMIT);
    let batch_size = batch_size.unwrap_or(DEFAULT_BATCH).max(1);
    let started = Instant::now();

    // rusqlite ≥0.33 moved the multi-statement tail check INTO
    // `Connection::prepare` (0.32 only checked it via the `extra_check`
    // feature), so "SELECT 1; SELECT 2" now errors where it used to
    // prepare the first statement. Script mode splits in the UI (#2077),
    // but the driver-level tolerance is pinned by the registry test
    // `execute_query_allows_multi_statement` — retry at each top-level
    // boundary until one prepares, the way 0.32's tail-discarding
    // prepare behaved. The loop (not the first cut) is the point: a
    // trigger body hides `;` behind BEGIN...END, an early cut lands
    // inside it, fails to prepare, and the next cut is tried.
    let mut stmt = match conn.prepare(sql) {
        Ok(stmt) => stmt,
        Err(Error::MultipleStatement) => {
            let mut last_err = None;
            let mut prepared = None;
            for cut in statement_cuts(sql) {
                match conn.prepare(&sql[..cut]) {
                    Ok(s) => {
                        prepared = Some(s);
                        break;
                    }
                    Err(e) => {
                        last_err.get_or_insert(e);
                    }
                }
            }
            match prepared {
                Some(s) => s,
                None => return Err(last_err.unwrap_or(Error::MultipleStatement).into()),
            }
        }
        Err(e) => return Err(e.into()),
    };

    let col_count = stmt.column_count();
    if col_count == 0 {
        // Non-SELECT (DDL/DML): execute and report changes.
        let affected = stmt.execute([])? as u64;
        emit(QueryEvent::Done {
            row_count: 0,
            truncated: false,
            affected_rows: Some(affected),
            elapsed_ms: elapsed_ms(started),
        })?;
        return Ok(());
    }

    let names: Vec<String> = (0..col_count)
        .map(|i| stmt.column_name(i).unwrap_or("").to_owned())
        .collect();
    emit(QueryEvent::Columns { names })?;

    stream_rows(&mut stmt, col_count, limit, batch_size, started, &mut emit)
}

/// The top-level `;` cut positions — the statement boundaries SQLite's
/// `sqlite3_prepare_v2` reports as the tail. Quote/comment aware: a `;`
/// inside a string, a double-quoted identifier, a backtick/bracket
/// identifier, a `--` line or a `/* */` block does not count. Doubled-quote
/// escapes (`''`, `""`) stay inside the string. A trigger body's `;` DOES
/// count — the retry loop in [`execute_streaming`] steps past it (the
/// fragment fails to prepare, the next cut is tried).
fn statement_cuts(sql: &str) -> Vec<usize> {
    let bytes = sql.as_bytes();
    let mut cuts = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\'' | b'"' | b'`' | b'[' => {
                let open = bytes[i];
                // A bracket identifier closes on `]`, not on a second `[`.
                let close = if open == b'[' { b']' } else { open };
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == close {
                        // '' / "" escape — ` and [ have no doubling.
                        if (open == b'\'' || open == b'"')
                            && i + 1 < bytes.len()
                            && bytes[i + 1] == close
                        {
                            i += 2;
                            continue;
                        }
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            b'-' if bytes.get(i + 1) == Some(&b'-') => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(bytes.len());
            }
            b';' => {
                cuts.push(i);
                i += 1;
            }
            _ => i += 1,
        }
    }
    cuts
}

/// The text up to the first top-level `;` — the first statement boundary.
/// Test-side convenience over [`statement_cuts`] (the retry loop walks
/// every cut itself).
#[cfg(test)]
fn first_statement(sql: &str) -> &str {
    let cut = statement_cuts(sql).first().copied().unwrap_or(sql.len());
    &sql[..cut]
}

fn stream_rows(
    stmt: &mut Statement<'_>,
    col_count: usize,
    limit: usize,
    batch_size: usize,
    started: Instant,
    emit: &mut impl FnMut(QueryEvent) -> ConnectionResult<()>,
) -> ConnectionResult<()> {
    let mut rows = stmt.query([])?;

    // Cells are written straight into one JSON buffer per batch — no
    // intermediate Value tree, no per-row Vec (#2043).
    let mut buf = String::with_capacity(batch_size * 64);
    let mut row_in_batch = 0usize;
    let mut offset: u64 = 0;
    let mut row_count: u64 = 0;
    let mut truncated = false;

    loop {
        let row = match rows.next() {
            Ok(Some(r)) => r,
            Ok(None) => break,
            Err(e) => return Err(e.into()),
        };

        // Fetch first, then check — the flag must mean "a (limit+1)th row
        // exists", not "we reached the limit" (#2031). Exactly-`limit` rows
        // end via `Ok(None)` above and stay untruncated.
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
        for i in 0..col_count {
            if i > 0 {
                buf.push(',');
            }
            let v = row.get_ref(i)?;
            write_value_ref(&mut buf, v);
        }
        buf.push(']');
        row_in_batch += 1;
        row_count += 1;

        if row_in_batch >= batch_size {
            buf.push(']');
            let ev = QueryEvent::Rows {
                // #2706: from_string_unchecked — the buffer is written by
                // the cell helpers below, so the validity re-scan per
                // batch bought nothing.
                rows: unsafe { RawValue::from_string_unchecked(buf.clone()) },
                offset,
            };
            offset += batch_size as u64;
            row_in_batch = 0;
            // #2724 #9: reuse the buffer — one exact-size clone for the
            // event instead of a 64 B/cell re-seed that grows again over
            // the next batch.
            buf.clear();
            emit(ev)?;
        }
    }

    if row_in_batch > 0 {
        buf.push(']');
        emit(QueryEvent::Rows {
            rows: unsafe { RawValue::from_string_unchecked(std::mem::take(&mut buf)) },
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
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

/// Cell → JSON text, written straight into the batch buffer (#2043).
fn write_value_ref(out: &mut String, v: ValueRef<'_>) {
    match v {
        ValueRef::Null => out.push_str("null"),
        ValueRef::Integer(i) => query::write_i64_json(out, i),
        ValueRef::Real(f) => {
            if f.is_finite() {
                query::write_f64_json(out, f);
            } else {
                // sqlite keeps non-finite reals as strings (#2035 parity).
                // #2292 R12: Display straight into the string slot — the
                // float's words (NaN/inf/-inf) need no escaping.
                query::write_display_json(out, &f);
            }
        }
        ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
            Ok(s) => query::write_json_str(out, s),
            Err(_) => query::write_json_str(out, &String::from_utf8_lossy(bytes)),
        },
        // #2706: blob digits go straight into the batch buffer — the
        // temp hex String + write!-per-byte + re-copy is gone (#2292-R12
        // pattern, shared digit writer).
        ValueRef::Blob(bytes) => {
            out.push('"');
            out.push_str("X'");
            query::write_hex_digits(out, bytes);
            out.push('\'');
            out.push('"');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    /// The multi-statement tail slice (rusqlite ≥0.33 prepare rejects tails):
    /// every quote/comment form that must NOT count as a boundary.
    #[test]
    fn first_statement_cuts_at_the_first_top_level_semicolon() {
        assert_eq!(first_statement("SELECT 1; SELECT 2"), "SELECT 1");
        assert_eq!(first_statement("SELECT 'a;b'; SELECT 2"), "SELECT 'a;b'");
        assert_eq!(
            first_statement("SELECT 'it''s; ok'; SELECT 2"),
            "SELECT 'it''s; ok'"
        );
        assert_eq!(
            first_statement("SELECT \"a;b\", `c;d`, [e;f]; SELECT 2"),
            "SELECT \"a;b\", `c;d`, [e;f]"
        );
        assert_eq!(
            first_statement("-- x;y\nSELECT 1; SELECT 2"),
            "-- x;y\nSELECT 1"
        );
        assert_eq!(
            first_statement("/* a;b */ SELECT 1 ; SELECT 2"),
            "/* a;b */ SELECT 1 "
        );
        // No boundary — the whole text is the first statement.
        assert_eq!(first_statement("SELECT 1"), "SELECT 1");
    }

    /// A trigger body hides `;` behind BEGIN...END — the retry loop must
    /// step past the body's semicolons and prepare the WHOLE CREATE
    /// TRIGGER (security review, wave 3b: the first cut alone would
    /// slice inside the body and fail to prepare). Pins the 0.32
    /// tail-discarding behaviour across the rusqlite bump.
    #[test]
    fn streaming_prepares_a_trigger_with_a_trailing_statement() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE nums (n INTEGER);")
            .unwrap();
        let sql = "CREATE TRIGGER trg AFTER INSERT ON nums \
                   BEGIN UPDATE nums SET n = n WHERE n > 100; END; \
                   SELECT count(*) FROM nums";
        let mut saw_done = false;
        execute_streaming(&conn, sql, None, None, |ev| {
            if matches!(ev, QueryEvent::Done { .. }) {
                saw_done = true;
            }
            Ok(())
        })
        .unwrap();
        assert!(saw_done, "the trailing SELECT must stream to Done");
        let triggers: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'trigger'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            triggers, 1,
            "the whole CREATE TRIGGER must prepare, not a body fragment"
        );
    }

    fn seed_nums() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE nums (n INTEGER);")
            .unwrap();
        for i in 1..=10 {
            conn.execute("INSERT INTO nums(n) VALUES (?1)", [i])
                .unwrap();
        }
        conn
    }

    fn collect(sql: &str, limit: Option<usize>) -> (Vec<QueryEvent>, bool) {
        let conn = seed_nums();
        let mut events = Vec::new();
        let result = execute_streaming(&conn, sql, limit, Some(3), |ev| {
            events.push(ev);
            Ok(())
        });
        (events, result.is_ok())
    }

    #[test]
    fn streams_columns_batches_done() {
        let (events, ok) = collect("SELECT n FROM nums ORDER BY n", None);
        assert!(ok);
        assert!(matches!(events.first(), Some(QueryEvent::Columns { .. })));
        let row_batches: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, QueryEvent::Rows { .. }))
            .collect();
        assert!(row_batches.len() >= 3); // 10 rows / batch 3
        match events.last() {
            Some(QueryEvent::Done {
                row_count,
                truncated,
                ..
            }) => {
                assert_eq!(*row_count, 10);
                assert!(!*truncated);
            }
            other => panic!("expected Done, got {other:?}"),
        }
    }

    #[test]
    fn respects_limit_truncation() {
        let (events, ok) = collect("SELECT n FROM nums ORDER BY n", Some(4));
        assert!(ok);
        match events.last() {
            Some(QueryEvent::Done {
                row_count,
                truncated,
                ..
            }) => {
                assert_eq!(*row_count, 4);
                assert!(*truncated);
            }
            other => panic!("expected Done, got {other:?}"),
        }
    }

    #[test]
    fn exactly_limit_rows_are_not_truncated() {
        // #2031 boundary: a result of exactly `limit` rows has no tail —
        // `truncated` must stay false (the loop probes past the limit).
        let (events, ok) = collect("SELECT n FROM nums WHERE n <= 4 ORDER BY n", Some(4));
        assert!(ok);
        match events.last() {
            Some(QueryEvent::Done {
                row_count,
                truncated,
                ..
            }) => {
                assert_eq!(*row_count, 4);
                assert!(!*truncated);
            }
            other => panic!("expected Done, got {other:?}"),
        }
    }

    #[test]
    fn limit_plus_one_rows_truncated() {
        // Mirror of the boundary above: one row past the limit → flag set.
        let (events, ok) = collect("SELECT n FROM nums ORDER BY n", Some(10));
        assert!(ok);
        match events.last() {
            Some(QueryEvent::Done {
                row_count,
                truncated,
                ..
            }) => {
                assert_eq!(*row_count, 10);
                assert!(!*truncated); // 10 rows, limit 10 → no tail
            }
            other => panic!("expected Done, got {other:?}"),
        }
        let (events, ok) = collect("SELECT n FROM nums ORDER BY n", Some(9));
        assert!(ok);
        match events.last() {
            Some(QueryEvent::Done {
                row_count,
                truncated,
                ..
            }) => {
                assert_eq!(*row_count, 9);
                assert!(*truncated); // 10 rows, limit 9 → tail of 1
            }
            other => panic!("expected Done, got {other:?}"),
        }
    }

    #[test]
    fn dml_reports_affected() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE t(id INTEGER); INSERT INTO t VALUES (1),(2);")
            .unwrap();
        let mut events = Vec::new();
        execute_streaming(&conn, "DELETE FROM t", None, None, |ev| {
            events.push(ev);
            Ok(())
        })
        .unwrap();
        match events.as_slice() {
            [QueryEvent::Done {
                affected_rows: Some(2),
                row_count: 0,
                ..
            }] => {}
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn never_buffers_all_rows_in_one_event() {
        let (events, ok) = collect("SELECT n FROM nums ORDER BY n", None);
        assert!(ok);
        for ev in &events {
            if let QueryEvent::Rows { rows, .. } = ev {
                let parsed: Vec<serde_json::Value> = serde_json::from_str(rows.get()).unwrap();
                assert!(parsed.len() <= 3);
            }
        }
    }

    #[test]
    fn empty_sql_is_invalid_config() {
        let conn = Connection::open_in_memory().unwrap();
        let err = execute_streaming(&conn, "   ", None, None, |_| Ok(())).unwrap_err();
        assert!(matches!(err, ConnectionError::InvalidConfig { .. }));
    }

    #[test]
    fn emit_failure_propagates() {
        let conn = seed_nums();
        let err = execute_streaming(&conn, "SELECT n FROM nums", Some(2), Some(1), |_| {
            Err(ConnectionError::io("channel closed"))
        })
        .unwrap_err();
        assert!(matches!(err, ConnectionError::Io { .. }));
    }

    #[test]
    fn big_integers_go_as_strings() {
        let mut small = String::new();
        query::write_i64_json(&mut small, 42);
        assert_eq!(small, "42");
        let mut big = String::new();
        query::write_i64_json(&mut big, 9007199254740993);
        assert_eq!(big, "\"9007199254740993\"");
    }

    /// #2043: the batch buffer must serialize to the same JSON shape the
    /// old `Vec<Vec<Value>>` path produced (golden bytes on a fixture db).
    #[test]
    fn batch_json_matches_value_tree_shape() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE t(i INTEGER, f REAL, s TEXT, b BLOB, n NULL);
             INSERT INTO t VALUES (1, 2.5, 'a\"b', X'ff', NULL), (9007199254740993, -0.5, NULL, NULL, NULL);",
        )
        .unwrap();
        let (events, ok) = {
            let mut events = Vec::new();
            let ok = execute_streaming(&conn, "SELECT * FROM t", None, Some(10), |ev| {
                events.push(ev);
                Ok(())
            })
            .is_ok();
            (events, ok)
        };
        assert!(ok);
        let rows_json = events
            .iter()
            .find_map(|e| match e {
                QueryEvent::Rows { rows, .. } => Some(rows.get().to_owned()),
                _ => None,
            })
            .expect("rows batch");
        assert_eq!(
            rows_json,
            r#"[[1,2.5,"a\"b","X'ff'",null],["9007199254740993",-0.5,null,null,null]]"#
        );
    }
}
