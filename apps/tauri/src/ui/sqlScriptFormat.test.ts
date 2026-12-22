//! #2080: the port of the Flutter `sql_script_format_test.dart` — the
//! behaviour parity is the point, plus the fixture-script idempotency the
//! issue's Done-when demands.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatSqlScript } from "./sqlScriptFormat";

describe("formatSqlScript (#2080)", () => {
  it("uppercases SQL keywords and leaves identifiers", () => {
    expect(formatSqlScript("select id from users where name = 'Ada'")).toBe(
      "SELECT id FROM users WHERE name = 'Ada'",
    );
  });

  describe("leaves what is not code as written (#1566)", () => {
    it("string literals", () => {
      expect(
        formatSqlScript("select * from t where status = 'not null'"),
      ).toBe("SELECT * FROM t WHERE status = 'not null'");
    });

    it("doubled quotes and backslash escapes inside a literal", () => {
      expect(formatSqlScript("select 'it''s in order', 'a\\' or b' from t")).toBe(
        "SELECT 'it''s in order', 'a\\' or b' FROM t",
      );
    });

    it("quoted identifiers, PostgreSQL and MySQL", () => {
      expect(formatSqlScript('select "order", "desc" from t')).toBe(
        'SELECT "order", "desc" FROM t',
      );
      expect(formatSqlScript("select `limit` from t")).toBe(
        "SELECT `limit` FROM t",
      );
    });

    it("dollar-quoted function bodies", () => {
      expect(
        formatSqlScript("create function f() returns void as $body language sql"),
      ).toBe("CREATE function f() returns void AS $body language sql");
      expect(formatSqlScript("do $fn$ begin null; end $fn$")).toBe(
        "do $fn$ begin null; end $fn$",
      );
    });

    it("line and block comments", () => {
      expect(
        formatSqlScript("-- set in prod\nselect 1 /* and not here */ from t"),
      ).toBe("-- set in prod\nSELECT 1 /* and not here */ FROM t");
    });

    it("an unterminated literal runs to the end", () => {
      expect(formatSqlScript("select 'from where")).toBe("SELECT 'from where");
    });
  });

  it("keeps the length of the script", () => {
    const sql = "select a, \"b\" from t -- x\nwhere c = 'and' and d is null";
    expect(formatSqlScript(sql).length).toBe(sql.length);
  });

  describe("backslashes follow the dialect", () => {
    it("PostgreSQL: a literal ending in \\ does not swallow the next one", () => {
      expect(
        formatSqlScript("select 'C:\\', 'not null' from t", {
          backslashEscapes: false,
        }),
      ).toBe("SELECT 'C:\\', 'not null' FROM t");
    });

    it("SQLite: the same", () => {
      expect(
        formatSqlScript("select 'C:\\' as p where x = 'and'", {
          backslashEscapes: false,
        }),
      ).toBe("SELECT 'C:\\' AS p WHERE x = 'and'");
    });

    it("MySQL (and unknown): \\' is an escaped quote inside the literal", () => {
      expect(formatSqlScript("select 'it\\'s or not' from t")).toBe(
        "SELECT 'it\\'s or not' FROM t",
      );
      expect(
        formatSqlScript("select 'it\\'s or not' from t", {
          backslashEscapes: true,
        }),
      ).toBe("SELECT 'it\\'s or not' FROM t");
    });

    it("E'…' escape strings honour the backslash in every dialect", () => {
      expect(
        formatSqlScript("select E'a\\'b', 'c' from t", {
          backslashEscapes: false,
        }),
      ).toBe("SELECT E'a\\'b', 'c' FROM t");
    });
  });

  describe("idempotency on the fixture scripts", () => {
    const fixtures = [
      `${process.cwd()}/fixtures/format/script.sql`,
    ];
    for (const path of fixtures) {
      const script = readFileSync(path, "utf8");
      const name = path.split("/").pop()!;
      it(`${name}: format(format(x)) == format(x)`, () => {
        for (const backslashEscapes of [true, false]) {
          const once = formatSqlScript(script, { backslashEscapes });
          expect(formatSqlScript(once, { backslashEscapes })).toBe(once);
        }
      });
      it(`${name}: the format keeps the length`, () => {
        expect(formatSqlScript(script).length).toBe(script.length);
      });
    }
  });
});