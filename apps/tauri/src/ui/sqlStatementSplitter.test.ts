import { describe, expect, it } from "vitest";
import { splitStatements, statementAt } from "./sqlStatementSplitter";

const texts = (sql: string, backslashEscapes = true) =>
  splitStatements(sql, backslashEscapes).map((s) => sql.slice(s.start, s.end));

describe("splitStatements (#2077 — sql_statement_splitter port)", () => {
  it("splits on code-level semicolons and trims blanks", () => {
    expect(texts("SELECT 1; SELECT 2;")).toEqual(["SELECT 1", "SELECT 2"]);
    expect(texts("  SELECT 1 ;\n\n  SELECT 2  \n")).toEqual([
      "SELECT 1",
      "SELECT 2",
    ]);
    expect(texts("SELECT 1")).toEqual(["SELECT 1"]);
  });

  it("ignores semicolons in strings, comments and dollar quotes", () => {
    expect(texts("SELECT 'a;b'; SELECT 2")).toEqual([
      "SELECT 'a;b'",
      "SELECT 2",
    ]);
    // The comment stays with the statement it precedes (the Dart port
    // trims blanks only — comment text is statement text).
    expect(texts("SELECT 1; -- trailing ; comment\nSELECT 2")).toEqual([
      "SELECT 1",
      "-- trailing ; comment\nSELECT 2",
    ]);
    expect(texts("SELECT 1; /* block ; comment */ SELECT 2")).toEqual([
      "SELECT 1",
      "/* block ; comment */ SELECT 2",
    ]);
    expect(texts("SELECT $$ ; $$; SELECT 2")).toEqual([
      "SELECT $$ ; $$",
      "SELECT 2",
    ]);
    expect(texts('SELECT "a;b"; SELECT 2')).toEqual([
      'SELECT "a;b"',
      "SELECT 2",
    ]);
  });

  it("honours the dialect's backslash-escape rule", () => {
    // PostgreSQL/SQLite: \' does NOT escape — the literal ends at the second
    // quote and the ; splits the statements (the guard's hidden-second test
    // vector).
    expect(texts("SELECT 'a\\'; SELECT 2", false)).toEqual([
      "SELECT 'a\\'",
      "SELECT 2",
    ]);
    // MySQL: \' escapes, so the literal swallows the ; and runs to EOF —
    // one statement.
    expect(texts("SELECT 'a\\'; SELECT 2", true)).toEqual([
      "SELECT 'a\\'; SELECT 2",
    ]);
  });

  it("produces nothing for a blank-only script", () => {
    expect(splitStatements("")).toEqual([]);
    expect(splitStatements("   \n ")).toEqual([]);
    // A comment-only script keeps its text as one span — the backend's
    // empty-query rule refuses it (the Dart splitter behaves the same).
    expect(texts("-- only a comment")).toEqual(["-- only a comment"]);
  });

  it("records the 1-based line of each statement", () => {
    const spans = splitStatements("SELECT 1;\n\n-- note\nSELECT 2;");
    // The second statement's span starts at the comment it precedes.
    expect(spans.map((s) => s.line)).toEqual([1, 3]);
  });
});

describe("statementAt (#2077 — cursor targeting)", () => {
  const sql = "SELECT 1;\nSELECT 2;\nSELECT 3;";
  const spans = splitStatements(sql);
  const textAt = (s: (typeof spans)[number]) => sql.slice(s.start, s.end);

  it("returns the statement the caret is inside", () => {
    // Inside the second statement.
    const caret = sql.indexOf("SELECT 2") + 3;
    expect(textAt(statementAt(spans, caret)!)).toBe("SELECT 2");
  });

  it("falls back to the statement above between statements", () => {
    // Right after the first `;` (a blank before statement two).
    const caret = sql.indexOf("SELECT 1;") + "SELECT 1;".length;
    expect(textAt(statementAt(spans, caret)!)).toBe("SELECT 1");
    // On the newline between two and three.
    const blank = sql.indexOf("\n", sql.indexOf("SELECT 2;") + 1);
    expect(textAt(statementAt(spans, blank)!)).toBe("SELECT 2");
  });

  it("falls back to the first statement before the first one", () => {
    expect(textAt(statementAt(spans, 0)!)).toBe("SELECT 1");
  });

  it("returns null for an empty script", () => {
    expect(statementAt([], 0)).toBeNull();
  });
});