//! Query result streaming events (shared IPC shape).

use serde::Serialize;
use serde_json::value::RawValue;

/// Events pushed over a Tauri [`tauri::ipc::Channel`] during `db_execute_query`.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum QueryEvent {
    Columns {
        names: Vec<String>,
    },
    Rows {
        /// One JSON array of row arrays, built cell-by-cell in a string
        /// buffer — the intermediate `Value` tree per batch is gone (#2043).
        /// `RawValue` serializes verbatim, so the wire bytes are the batch
        /// JSON itself and the TS side sees plain `unknown[][]`.
        rows: Box<RawValue>,
        offset: u64,
    },
    Done {
        row_count: u64,
        truncated: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        affected_rows: Option<u64>,
        elapsed_ms: u64,
    },
    /// Typed stream failure — the same [`super::error::ConnectionError`]
    /// every command path carries, so TS can branch on `kind` (#2116).
    Error {
        error: super::error::ConnectionError,
    },
}

// --- Cell writers (#2043) ---------------------------------------------------
//
// Every driver decodes a cell and writes its JSON text straight into the
// batch buffer. Output matches `serde_json::to_string(&Value)` byte for
// byte: same escaping rules, same number formatting (ryu via to_writer).

/// JSON-escaped string, written directly (no temporary `String` for the
/// quoted value). Matches serde_json's default escaping: `"` `\` and
/// control chars (< 0x20) escaped, `/` and non-ASCII verbatim.
pub(crate) fn write_json_str(out: &mut String, s: &str) {
    out.push('"');
    let bytes = s.as_bytes();
    let mut start = 0;
    for (i, b) in bytes.iter().copied().enumerate() {
        let escaped: Option<&str> = match b {
            b'"' => Some("\\\""),
            b'\\' => Some("\\\\"),
            b'\n' => Some("\\n"),
            b'\r' => Some("\\r"),
            b'\t' => Some("\\t"),
            0x08 => Some("\\b"),
            0x0c => Some("\\f"),
            c if c < 0x20 => {
                // \u00XX — the named escapes above cover the rest.
                const HEX: &[u8; 16] = b"0123456789abcdef";
                // Inline into `out` via a small temp is fine here: control
                // chars are rare in practice.
                out.push_str(&s[start..i]);
                out.push_str("\\u00");
                out.push(HEX[(c >> 4) as usize] as char);
                out.push(HEX[(c & 0xf) as usize] as char);
                start = i + 1;
                continue;
            }
            _ => None,
        };
        if let Some(esc) = escaped {
            out.push_str(&s[start..i]);
            out.push_str(esc);
            start = i + 1;
        }
    }
    out.push_str(&s[start..]);
    out.push('"');
}

/// #2035: JS doubles lose precision beyond ±2^53 — big integers travel
/// as JSON strings so grid / staging / WHERE keep the exact id.
pub(crate) fn write_i64_json(out: &mut String, v: i64) {
    if v.unsigned_abs() > (1u64 << 53) - 1 {
        write_json_str(out, &v.to_string());
    } else {
        use std::fmt::Write;
        let _ = write!(out, "{v}");
    }
}

pub(crate) fn write_u64_json(out: &mut String, v: u64) {
    if v > (1u64 << 53) - 1 {
        write_json_str(out, &v.to_string());
    } else {
        use std::fmt::Write;
        let _ = write!(out, "{v}");
    }
}

/// ryu-formatted finite double, or `null` when `from_f64` rejects it
/// (NaN/±inf) — pg/mysql behaviour.
pub(crate) fn write_f64_json(out: &mut String, v: f64) {
    match serde_json::Number::from_f64(v) {
        // #2292 R12: Number's Display writes through the formatter — the
        // per-cell temp String is gone (bytes identical to to_string).
        Some(n) => {
            use std::fmt::Write;
            let _ = write!(out, "{n}");
        }
        None => out.push_str("null"),
    }
}

/// #2292 R12: write a Display value into the JSON string slot directly —
/// no temp String per cell. The callers' values (decimals, non-finite
/// floats) render JSON-safe: digits, '.', '-' and NaN/inf words only.
pub(crate) fn write_display_json(out: &mut String, v: &impl std::fmt::Display) {
    use std::fmt::Write;
    out.push('"');
    let _ = write!(out, "{v}");
    out.push('"');
}

const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

/// #2292 R12: blob cells go straight into the buffer as 0x-hex — the old
/// bytes_to_hex built a temp String per blob (and `write!` per byte inside
/// it). A table lookup beats both.
pub(crate) fn write_hex0x(out: &mut String, bytes: &[u8]) {
    // #2292 review: the OLD blob path wrapped bytes_to_hex in
    // write_json_str — the wire form is a QUOTED "0x…" string. Bare hex
    // digits would not even parse as JSON (`0x48` is not a token), so the
    // quotes belong to the helper every blob call site shares.
    out.push('"');
    out.push_str("0x");
    for b in bytes {
        out.push(HEX_DIGITS[(b >> 4) as usize] as char);
        out.push(HEX_DIGITS[(b & 0xf) as usize] as char);
    }
    out.push('"');
}

/// Writes `value` verbatim — for cells that already decoded into a
/// `serde_json::Value` (jsonb columns).
pub(crate) fn write_value_json(out: &mut String, value: &serde_json::Value) {
    // #2292 R12: Value's Display is the compact serializer — same bytes,
    // no temp String per jsonb cell.
    use std::fmt::Write;
    let _ = write!(out, "{value}");
}

/// `[a,b,c]` with a per-item writer.
pub(crate) fn write_json_array<T>(
    out: &mut String,
    items: &[T],
    mut write_item: impl FnMut(&mut String, &T),
) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_item(out, item);
    }
    out.push(']');
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The escaper must agree with serde_json byte for byte (#2043).
    #[test]
    fn write_json_str_matches_serde_json() {
        for input in [
            "",
            "plain",
            "quote\"slash\\back",
            "tab\tnl\n cr\r bs\u{8} ff\u{c}",
            "ctrl\u{1}\u{1f}",
            "slash/and-nonascii-юникод-字",
        ] {
            let mut mine = String::new();
            write_json_str(&mut mine, input);
            let theirs = serde_json::to_string(&serde_json::Value::String(input.into()))
                .unwrap();
            assert_eq!(mine, theirs, "escaping diverged for {input:?}");
        }
    }

    /// Byte-equality against the old `Value` path: same shape, same
    /// 2^53-string rule (#2035/#2043).
    #[test]
    fn write_i64_json_matches_serde_json() {
        for (v, expected) in [
            (0i64, "0"),
            (42, "42"),
            (-1, "-1"),
            ((1u64 << 53) as i64 - 1, "9007199254740991"),
            (9007199254740993, "\"9007199254740993\""),
            (-9007199254740993, "\"-9007199254740993\""),
            (i64::MAX, "\"9223372036854775807\""),
        ] {
            let mut mine = String::new();
            write_i64_json(&mut mine, v);
            assert_eq!(mine, expected, "i64 {v}");
            // The old path produced the same text through Value.
            let old = if v.unsigned_abs() > (1u64 << 53) - 1 {
                serde_json::Value::String(v.to_string())
            } else {
                serde_json::Value::Number(v.into())
            };
            assert_eq!(mine, serde_json::to_string(&old).unwrap());
        }
    }

    /// #2292 review: byte parity against the old quoted bytes_to_hex
    /// wire form — blob cells are JSON STRINGS, not bare tokens.
    #[test]
    fn write_hex0x_matches_the_quoted_wire_form() {
        let mut out = String::new();
        write_hex0x(&mut out, &[0x48, 0x00, 0xff]);
        assert_eq!(out, "\"0x4800ff\"");
        let mut empty = String::new();
        write_hex0x(&mut empty, &[]);
        assert_eq!(empty, "\"0x\"");
    }
}