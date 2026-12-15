import { describe, expect, it } from "vitest";
import { splitScript } from "./script";

describe("splitScript", () => {
  it("splits a generated transaction script and drops the wrappers", () => {
    expect(
      splitScript(
        'BEGIN;\nUPDATE "users" SET "name" = \'ada\' WHERE "id" = 1;\nCOMMIT;\n',
      ),
    ).toEqual([`UPDATE "users" SET "name" = 'ada' WHERE "id" = 1`]);
  });

  it("drops START TRANSACTION / BEGIN TRANSACTION wrappers", () => {
    expect(
      splitScript("START TRANSACTION;\nDELETE FROM t;\nCOMMIT;"),
    ).toEqual(["DELETE FROM t"]);
    expect(
      splitScript("BEGIN TRANSACTION;\nDELETE FROM t;\nCOMMIT;"),
    ).toEqual(["DELETE FROM t"]);
  });

  it("keeps a semicolon inside quotes as content", () => {
    expect(splitScript(`BEGIN;\nUPDATE t SET c = 'a;b';\nCOMMIT;`)).toEqual([
      `UPDATE t SET c = 'a;b'`,
    ]);
    expect(splitScript(`BEGIN;\nUPDATE t SET c = "a;b";\nCOMMIT;`)).toEqual([
      `UPDATE t SET c = "a;b"`,
    ]);
    expect(splitScript("BEGIN;\nUPDATE t SET c = `a;b`;\nCOMMIT;")).toEqual([
      "UPDATE t SET c = `a;b`",
    ]);
  });

  it("honours doubled quotes and backslash escapes", () => {
    expect(splitScript(`BEGIN;\nUPDATE t SET c = 'it''s; fine';\nCOMMIT;`)).toEqual(
      [`UPDATE t SET c = 'it''s; fine'`],
    );
    // MySQL lexer: the escaped quote's `;` stays inside the literal.
    expect(
      splitScript(`BEGIN;\nUPDATE t SET c = 'it\\'; x';\nCOMMIT;`, true),
    ).toEqual([`UPDATE t SET c = 'it\\'; x'`]);
  });

  it("treats a backslash as a literal outside the MySQL lexer", () => {
    // pg/sqlite: a value ending in a backslash — the closing quote is the
    // quote, not an escape (#2087 security review: parser differential).
    expect(
      splitScript(`BEGIN;\nUPDATE t SET c = 'ab\\';\nCOMMIT;`, false),
    ).toEqual([`UPDATE t SET c = 'ab\\'`]);
  });

  it("keeps a semicolon inside a comment out of the split", () => {
    expect(
      splitScript("BEGIN;\n-- note; with a semicolon\nUPDATE t SET c = 1;\nCOMMIT;"),
    ).toEqual(["-- note; with a semicolon\nUPDATE t SET c = 1"]);
    expect(
      splitScript("BEGIN;\n/* block; comment */ UPDATE t SET c = 2;\nCOMMIT;"),
    ).toEqual(["/* block; comment */ UPDATE t SET c = 2"]);
  });

  it("does not split inside parentheses", () => {
    expect(
      splitScript("BEGIN;\nINSERT INTO t (a, b) VALUES (1, f(2, 3));\nCOMMIT;"),
    ).toEqual(["INSERT INTO t (a, b) VALUES (1, f(2, 3))"]);
  });

  it("returns an empty list for a wrapper-only or empty script", () => {
    expect(splitScript("BEGIN;\nCOMMIT;")).toEqual([]);
    expect(splitScript("")).toEqual([]);
    expect(splitScript("   \n  ")).toEqual([]);
  });

  it("applies a user-edited script verbatim (statement order kept)", () => {
    expect(
      splitScript(
        "UPDATE t SET a = 1 WHERE id = 1;\nUPDATE t SET b = 2 WHERE id = 2;",
      ),
    ).toEqual(["UPDATE t SET a = 1 WHERE id = 1", "UPDATE t SET b = 2 WHERE id = 2"]);
  });
});