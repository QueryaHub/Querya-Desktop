/**
 * SQL script formatter — the port of the Flutter
 * `core/actions/sql_script_format.dart` + `core/database/sql_lexical_scanner.dart`
 * pair (#2080). The decision is a PORT, not an npm formatter: the issue is a
 * functional-parity one, and the Dart behaviour is keyword uppercasing that
 * keeps every offset (no re-layout) while leaving literals, quoted
 * identifiers, comments and dollar-quoted bodies as written (#1566).
 *
 * `backslashEscapes` decides whether `\'` escapes a quote: it does in MySQL
 * (and when the dialect is unknown), not in PostgreSQL or SQLite, where
 * reading it as an escape would take the code after `'C:\'` for part of the
 * literal and the next literal for code. Only `E'...'` strings escape with
 * it in those dialects, so the prefix is honoured either way.
 */

const SQL_KEYWORDS = new Set([
  "ADD",
  "ALL",
  "ALTER",
  "AND",
  "AS",
  "ASC",
  "BEGIN",
  "BETWEEN",
  "BY",
  "CASE",
  "CAST",
  "COMMIT",
  "CREATE",
  "CROSS",
  "DELETE",
  "DESC",
  "DISTINCT",
  "DROP",
  "ELSE",
  "END",
  "EXCEPT",
  "EXISTS",
  "FROM",
  "FULL",
  "GROUP",
  "HAVING",
  "IN",
  "INNER",
  "INSERT",
  "INTERSECT",
  "INTO",
  "IS",
  "JOIN",
  "LEFT",
  "LIKE",
  "LIMIT",
  "NOT",
  "NULL",
  "OFFSET",
  "ON",
  "OR",
  "ORDER",
  "OUTER",
  "RETURNING",
  "RIGHT",
  "ROLLBACK",
  "SELECT",
  "SET",
  "TABLE",
  "THEN",
  "UNION",
  "UPDATE",
  "USING",
  "VALUES",
  "WHEN",
  "WHERE",
  "WITH",
]);

const SQL_WORD = /[A-Za-z_][A-Za-z0-9_]*/g;

/** The Dart `SqlLexicalScanner` segment kinds. */
export type SegmentKind =
  | "code"
  | "string"
  | "quotedIdentifier"
  | "comment"
  | "dollarQuoted";

export type Segment = { kind: SegmentKind; start: number; end: number };

const CH_DASH = 0x2d;
const CH_SLASH = 0x2f;
const CH_ASTERISK = 0x2a;
const CH_DOLLAR = 0x24;
const CH_SINGLE_QUOTE = 0x27;
const CH_DOUBLE_QUOTE = 0x22;
const CH_BACKTICK = 0x60;
const CH_BACKSLASH = 0x5c;
const CH_LF = 0x0a;
const CH_CR = 0x0d;

const DOLLAR_TAG = /\$[a-zA-Z0-9_]*\$/y;

/**
 * Whether the quote at `quote` opens a PostgreSQL escape string: `E'` or
 * `e'`, the `E` not being the end of a longer word (`TYPE'...'`).
 */
function isEscapeStringPrefix(sql: string, quote: number): boolean {
  if (quote < 1) return false;
  const e = sql.charCodeAt(quote - 1);
  if (e !== 0x45 && e !== 0x65) return false;
  if (quote < 2) return true;
  const before = sql.charCodeAt(quote - 2);
  const word =
    (before >= 0x30 && before <= 0x39) || // 0-9
    (before >= 0x41 && before <= 0x5a) || // A-Z
    (before >= 0x61 && before <= 0x7a) || // a-z
    before === 0x5f || // _
    before === 0x24; // $
  return !word;
}

/**
 * Segments that cover `sql` end to end, in order; neighbouring code is one
 * segment. An unterminated literal or comment runs to the end — the Dart
 * `SqlLexicalScanner.segments` port.
 */
export function segments(sql: string, backslashEscapes: boolean): Segment[] {
  const out: Segment[] = [];
  const len = sql.length;
  let codeStart = 0;
  let i = 0;

  const add = (kind: SegmentKind, start: number, end: number) => {
    if (start > codeStart) {
      out.push({ kind: "code", start: codeStart, end: start });
    }
    out.push({ kind, start, end });
    codeStart = end;
  };

  while (i < len) {
    const code = sql.charCodeAt(i);

    if (code === CH_DASH && i + 1 < len && sql.charCodeAt(i + 1) === CH_DASH) {
      let j = i + 2;
      while (j < len && sql.charCodeAt(j) !== CH_LF && sql.charCodeAt(j) !== CH_CR) {
        j++;
      }
      add("comment", i, j);
      i = j;
      continue;
    }

    if (code === CH_SLASH && i + 1 < len && sql.charCodeAt(i + 1) === CH_ASTERISK) {
      const close = sql.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      add("comment", i, end);
      i = end;
      continue;
    }

    if (code === CH_DOLLAR) {
      DOLLAR_TAG.lastIndex = i;
      const m = DOLLAR_TAG.exec(sql);
      if (m) {
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        const end = close === -1 ? len : close + tag.length;
        add("dollarQuoted", i, end);
        i = end;
        continue;
      }
    }

    if (code === CH_SINGLE_QUOTE) {
      const escapes = backslashEscapes || isEscapeStringPrefix(sql, i);
      let j = i + 1;
      while (j < len) {
        const curr = sql.charCodeAt(j);
        if (curr === CH_SINGLE_QUOTE) {
          if (j + 1 < len && sql.charCodeAt(j + 1) === CH_SINGLE_QUOTE) {
            j += 2;
          } else {
            j++;
            break;
          }
        } else if (escapes && curr === CH_BACKSLASH && j + 1 < len) {
          j += 2;
        } else {
          j++;
        }
      }
      add("string", i, j);
      i = j;
      continue;
    }

    if (code === CH_DOUBLE_QUOTE || code === CH_BACKTICK) {
      let j = i + 1;
      while (j < len) {
        if (sql.charCodeAt(j) === code) {
          if (j + 1 < len && sql.charCodeAt(j + 1) === code) {
            j += 2;
          } else {
            j++;
            break;
          }
        } else {
          j++;
        }
      }
      add("quotedIdentifier", i, j);
      i = j;
      continue;
    }

    i++;
  }
  if (len > codeStart) {
    out.push({ kind: "code", start: codeStart, end: len });
  }
  return out;
}

/**
 * Uppercases SQL keywords. Enough for the toolbar/palette "Format SQL"
 * without a parser.
 *
 * Only code is touched: string literals, quoted identifiers, comments and
 * dollar-quoted bodies are kept as written (#1566). Keywords keep their
 * length, so every offset into `sql` is the same offset into the result —
 * the caret does not move.
 */
export function formatSqlScript(
  sql: string,
  opts: { backslashEscapes?: boolean } = {},
): string {
  const backslashEscapes = opts.backslashEscapes ?? true;
  const out: string[] = [];
  for (const segment of segments(sql, backslashEscapes)) {
    const text = sql.slice(segment.start, segment.end);
    if (segment.kind !== "code") {
      out.push(text);
      continue;
    }
    out.push(
      text.replace(SQL_WORD, (word) => {
        const upper = word.toUpperCase();
        return SQL_KEYWORDS.has(upper) ? upper : word;
      }),
    );
  }
  return out.join("");
}