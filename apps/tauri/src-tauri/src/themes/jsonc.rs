//! The JSONC stripper (#2387) — 1:1 port of the TS `stripJsonc`
//! (`src/theme/parser/jsonc.ts`, itself the port of
//! `jsonc_preprocessor.dart`): the shipped theme samples are `.jsonc`, and
//! JSONC is stripped before decode even for `.json` files. String literals
//! are copied byte for byte (comment markers inside strings survive); a
//! trailing comma before `}`/`]` is dropped; an unterminated string or a
//! trailing backslash is copied to the end instead of throwing.

/// Strip JSONC comments and trailing commas from `input`.
pub fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        // Only the ASCII markers are matched here; a UTF-8 lead byte is
        // >= 0x80 and never equals `"`, `/` or `,`.
        match bytes[i] {
            b'"' => {
                let end = string_literal_end(input, i);
                out.push_str(&input[i..end]);
                i = end;
            }
            b'/' if i + 1 < bytes.len() && bytes[i + 1] == b'/' => {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < bytes.len() && bytes[i + 1] == b'*' => {
                i += 2;
                while i < bytes.len() {
                    if bytes[i] == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            }
            b',' => {
                // #2702: the lookahead skips comments too — a trailing
                // comma followed by `/* c */ }` must still drop, else the
                // strip output keeps the comma and serde_json rejects it.
                let mut j = i + 1;
                loop {
                    while j < bytes.len() && is_whitespace(bytes[j]) {
                        j += 1;
                    }
                    if j + 1 < bytes.len() && bytes[j] == b'/' && bytes[j + 1] == b'/' {
                        j += 2;
                        while j < bytes.len() && bytes[j] != b'\n' {
                            j += 1;
                        }
                        continue;
                    }
                    if j + 1 < bytes.len() && bytes[j] == b'/' && bytes[j + 1] == b'*' {
                        j += 2;
                        while j < bytes.len() {
                            if bytes[j] == b'*' && j + 1 < bytes.len() && bytes[j + 1] == b'/' {
                                j += 2;
                                break;
                            }
                            j += 1;
                        }
                        continue;
                    }
                    break;
                }
                // #2724 #10: the lookahead's gap memo — a comma followed by
                // PURE whitespace (the common `,\n  }` shape) was re-walked
                // byte-by-byte by the main loop; hand the gap over in one
                // slice instead. Gaps with comments fall through — they are
                // stripped, not copied.
                let gap = &input[i + 1..j];
                if !gap.is_empty() && gap.bytes().all(is_whitespace) {
                    i = j;
                    if !(j < bytes.len() && (bytes[j] == b'}' || bytes[j] == b']')) {
                        // The closer is absent — the comma itself stands.
                        out.push(',');
                    }
                    continue;
                }
                if j < bytes.len() && (bytes[j] == b'}' || bytes[j] == b']') {
                    i += 1;
                    continue;
                }
                out.push(',');
                i += 1;
            }
            _ => {
                // Copy one character — a non-ASCII char stays a char here,
                // so every index below stays on a char boundary.
                let ch = input[i..].chars().next().unwrap_or('\0');
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    out
}

fn is_whitespace(b: u8) -> bool {
    b == b' ' || b == b'\t' || b == b'\n' || b == b'\r'
}

/// Offset after the string literal that opens at `start` (a `"`): past its
/// closing quote, or the end of the input when it is not terminated. A
/// backslash escapes the next character (past the end is fine — the loop
/// condition ends the scan, matching the TS port).
fn string_literal_end(s: &str, start: usize) -> usize {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut i = start + 1;
    while i < len {
        if bytes[i] == b'\\' {
            i += 2;
            // The escaped character may be multi-byte; re-align to a char
            // boundary before the next slice (the byte scan cannot land
            // mid-escape by accident).
            while i < len && !s.is_char_boundary(i) {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'"' {
            return i + 1;
        }
        i += 1;
    }
    len
}

#[cfg(test)]
mod tests {
    use super::strip_jsonc;
    use serde_json::Value;

    fn strip_and_parse(raw: &str) -> Value {
        serde_json::from_str(&strip_jsonc(raw)).expect("stripped JSONC parses")
    }

    #[test]
    fn comments_and_trailing_commas_strip() {
        let raw = r#"{
  // line comment
  "name": "X", /* block comment */
  "colors": { "a": "1", },
  "list": [ "b", ],
}"#;
        let value = strip_and_parse(raw);
        assert_eq!(value["name"], "X");
        assert_eq!(value["colors"]["a"], "1");
        assert_eq!(value["list"][0], "b");
    }

    #[test]
    fn a_trailing_comma_before_a_comment_still_strips() {
        // #2702: the lookahead skipped whitespace only — a comma before a
        // comment survived and serde_json rejected the whole theme.
        let raw = r#"{"a": 1, /* c */ }"#;
        let value = strip_and_parse(raw);
        assert_eq!(value["a"], 1);
        let raw2 = "{\"a\": 1, // line\n}";
        let value2 = strip_and_parse(raw2);
        assert_eq!(value2["a"], 1);
        let raw3 = "[ 1, /* x */ 2, // y\n]";
        let value3 = strip_and_parse(raw3);
        assert_eq!(value3[1], 2);
        // A comma NOT before the closer still stays.
        let raw4 = r#"{"a": 1, /* c */ "b": 2}"#;
        let value4 = strip_and_parse(raw4);
        assert_eq!(value4["b"], 2);
    }

    #[test]
    fn comment_markers_inside_strings_survive() {
        let raw = r#"{"a": "// not a comment", "b": "/* nor this */", "c": "x}y"}"#;
        let value = strip_and_parse(raw);
        assert_eq!(value["a"], "// not a comment");
        assert_eq!(value["b"], "/* nor this */");
        assert_eq!(value["c"], "x}y");
    }

    #[test]
    fn an_unterminated_string_is_copied_to_the_end() {
        let raw = "{\"a\": \"oops";
        let stripped = strip_jsonc(raw);
        assert_eq!(stripped, raw);
    }

    #[test]
    fn an_escaped_quote_does_not_end_the_string() {
        let raw = r#"{"a": "say \"hi\"", "b": 1}"#;
        let value = strip_and_parse(raw);
        assert_eq!(value["a"], "say \"hi\"");
        assert_eq!(value["b"], 1);
    }

    #[test]
    fn multi_byte_escapes_stay_on_char_boundaries() {
        // A backslash-escaped multi-byte character must not panic the
        // byte scan (the char-boundary re-align covers it).
        let raw = "{\"emoji\": \"\\u00e9\\u4e2d\", \"ok\": true}";
        let value = strip_and_parse(raw);
        assert_eq!(value["ok"], true);
        let raw2 = "{\"a\": \"é中\"}";
        let value2 = strip_and_parse(raw2);
        assert_eq!(value2["a"], "é中");
    }

    #[test]
    fn the_shipped_jsonc_fixtures_strip_to_parseable_json() {
        // The drift-checked fixtures are the parse contract's data.
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/themes");
        for name in ["querya_custom_jsonc.jsonc", "invalid-trailing-comma.jsonc"] {
            let raw = std::fs::read_to_string(dir.join(name)).unwrap_or_else(|e| {
                panic!("fixture {name}: {e}");
            });
            let value = strip_and_parse(&raw);
            assert!(value.is_object(), "{name} strips to an object");
        }
    }
}