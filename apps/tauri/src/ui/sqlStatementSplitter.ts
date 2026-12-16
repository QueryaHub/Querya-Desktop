/**
 * SQL statement splitter — the port of the Flutter
 * `core/database/sql_statement_splitter.dart` (#2077). Splits a script into
 * statement ranges on code-level `;` only: semicolons inside string
 * literals, quoted identifiers, comments and dollar quotes do not end a
 * statement (the shared `SqlLexicalScanner` port in `sqlScriptFormat.ts`
 * classifies them, exactly like the Dart pair).
 *
 * `backslashEscapes` says whether `\'` escapes a quote inside `'...'` — true
 * for MySQL, false for PostgreSQL/SQLite (Flutter passes
 * `dialect.backslashEscapesQuotes`).
 */

import { segments } from "./sqlScriptFormat";

/** One statement of a script, as offsets into the script. */
export type SqlStatementSpan = {
  /** Offset of the first character of the statement (leading blanks skipped). */
  start: number;
  /** Offset after its last character (trailing blanks and the `;` excluded). */
  end: number;
  /** 1-based line of `start`. */
  line: number;
};

const CH_SEMICOLON = 0x3b;
const CH_LF = 0x0a;

function isBlank(c: number): boolean {
  return (
    c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0b || c === 0x0c
  );
}

/**
 * Splits `sql` into statement ranges. Blank-only spans (a trailing `;` or a
 * comment tail) produce none, like the Dart `close`.
 */
export function splitStatements(
  sql: string,
  backslashEscapes = true,
): SqlStatementSpan[] {
  const out: SqlStatementSpan[] = [];
  const len = sql.length;
  let segmentStart = 0;

  // Statement starts only move forward, so each statement's line is found by
  // counting newlines from the previous start instead of from the top of the
  // script: one pass in total (the Dart `lineAt` port, #1350).
  let lineCountedTo = 0;
  let line = 1;
  const lineAt = (offset: number): number => {
    while (lineCountedTo < offset) {
      if (sql.charCodeAt(lineCountedTo) === CH_LF) line++;
      lineCountedTo++;
    }
    return line;
  };

  const close = (end: number) => {
    let s = segmentStart;
    let e = end;
    while (s < e && isBlank(sql.charCodeAt(s))) s++;
    while (e > s && isBlank(sql.charCodeAt(e - 1))) e--;
    if (e > s) out.push({ start: s, end: e, line: lineAt(s) });
  };

  // A `;` ends a statement only in code: literals, quoted identifiers,
  // comments and dollar quotes are the scanner's other segments.
  for (const segment of segments(sql, backslashEscapes)) {
    if (segment.kind !== "code") continue;
    for (let i = segment.start; i < segment.end; i++) {
      if (sql.charCodeAt(i) === CH_SEMICOLON) {
        close(i);
        segmentStart = i + 1;
      }
    }
  }
  close(len);
  return out;
}

/**
 * The statement a caret at `offset` belongs to. Between statements (a blank
 * line, or after the last `;`) it is the statement above; before the first
 * statement it is the first one. Null for an empty script — the Dart
 * `SqlStatementSplitter.at` port.
 */
export function statementAt(
  spans: SqlStatementSpan[],
  offset: number,
): SqlStatementSpan | null {
  if (spans.length === 0) return null;
  for (const s of spans) {
    if (offset >= s.start && offset <= s.end) return s;
  }
  let above: SqlStatementSpan | null = null;
  for (const s of spans) {
    if (s.end <= offset) above = s;
  }
  return above ?? spans[0];
}