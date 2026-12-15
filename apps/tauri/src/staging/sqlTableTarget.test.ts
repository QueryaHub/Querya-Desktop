import { describe, expect, it } from "vitest";
import {
  extractTableTarget,
  sqlResultGridSaveEnabled,
} from "./sqlTableTarget";

/* Port of Flutter `test/core/database/sql_table_target_extractor_test.dart`. */

describe("extractTableTarget", () => {
  it("extracts table name from simple SELECT", () => {
    expect(extractTableTarget("SELECT * FROM users")).toEqual({
      tableName: "users",
      schema: null,
    });
  });

  it("extracts schema and table from quoted identifiers", () => {
    expect(
      extractTableTarget(
        'SELECT id, name FROM "public"."accounts" WHERE id > 10',
      ),
    ).toEqual({ tableName: "accounts", schema: "public" });
  });

  it("extracts schema and table from MySQL backticks", () => {
    expect(
      extractTableTarget(
        "SELECT * FROM `shop_db`.`orders` ORDER BY date DESC",
      ),
    ).toEqual({ tableName: "orders", schema: "shop_db" });
  });

  it("extracts public.t from a simple qualified FROM", () => {
    expect(extractTableTarget("SELECT * FROM public.t")).toEqual({
      tableName: "t",
      schema: "public",
    });
  });

  it("re-splits a catalog-qualified three-part FROM", () => {
    // `catalog.schema.table` (pg): the LAST identifier is the table,
    // the one before it the schema (#2087 review).
    expect(extractTableTarget("SELECT * FROM shopdb.public.accounts")).toEqual({
      tableName: "accounts",
      schema: "public",
    });
  });

  it("returns null for queries with JOINs to avoid ambiguous mutations", () => {
    expect(
      extractTableTarget(
        "SELECT u.id, o.amount FROM users u JOIN orders o ON u.id = o.user_id",
      ),
    ).toBeNull();
  });

  it("returns null for comma FROM", () => {
    expect(extractTableTarget("SELECT * FROM a, b")).toBeNull();
    expect(
      extractTableTarget("SELECT * FROM users u, orders o WHERE u.id = o.user_id"),
    ).toBeNull();
  });

  it("returns null for subquery FROM", () => {
    expect(extractTableTarget("SELECT * FROM (SELECT * FROM users) x")).toBeNull();
  });

  it("returns null for VALUES", () => {
    expect(extractTableTarget("VALUES (1, 2)")).toBeNull();
    expect(extractTableTarget("SELECT * FROM (VALUES (1)) v")).toBeNull();
  });

  it("returns null for empty or non-FROM queries", () => {
    expect(extractTableTarget("")).toBeNull();
    expect(extractTableTarget("SELECT 1 + 1")).toBeNull();
  });

  it("ignores FROM inside expressions and string literals", () => {
    expect(
      extractTableTarget(
        "SELECT extract(epoch FROM created_at), name FROM events WHERE name = 'join'",
      ),
    ).toEqual({ tableName: "events", schema: null });
  });

  it("returns null for non-SELECT queries", () => {
    expect(
      extractTableTarget("DELETE FROM users WHERE id = 1 RETURNING id"),
    ).toBeNull();
    expect(extractTableTarget("INSERT INTO archive SELECT * FROM users")).toBeNull();
    expect(
      extractTableTarget('UPDATE users SET name = "foo" WHERE id = 1'),
    ).toBeNull();
    expect(extractTableTarget("EXPLAIN SELECT * FROM users")).toBeNull();
    expect(extractTableTarget("EXPLAIN ANALYZE SELECT * FROM users")).toBeNull();
    expect(
      extractTableTarget("WITH cte AS (SELECT 1) SELECT * FROM users"),
    ).toBeNull();
  });

  it("extracts the table from a SELECT preceded by comments", () => {
    expect(extractTableTarget("-- Fetch all users\nSELECT * FROM users")).toEqual({
      tableName: "users",
      schema: null,
    });
    expect(extractTableTarget("/* Block comment */ SELECT * FROM users")).toEqual({
      tableName: "users",
      schema: null,
    });
  });
});

describe("sqlResultGridSaveEnabled", () => {
  it("is true for a simple SELECT when the PK columns are in the result", () => {
    expect(
      sqlResultGridSaveEnabled("SELECT * FROM public.t", ["id", "name"], ["id"]),
    ).toBe(true);
  });

  it("is false when the key name is an alias or an expression (#1772)", () => {
    for (const sql of [
      "SELECT number AS id, name FROM t",
      "SELECT number id, name FROM t",
      "SELECT id + 0 AS id, name FROM t",
      "SELECT CAST(number AS int) AS id, name FROM t",
    ]) {
      expect(sqlResultGridSaveEnabled(sql, ["id", "name"], ["id"]), sql).toBe(
        false,
      );
    }
  });

  it("is true when the key is selected as its own column (#1772)", () => {
    for (const sql of [
      "SELECT id, name FROM t",
      "SELECT t.id, t.name FROM t",
      'SELECT "id", name FROM t',
      "SELECT id AS id, name FROM t",
      "SELECT DISTINCT id, name FROM t",
      "SELECT t.*, 1 AS extra FROM t",
      "SELECT ID, name FROM t",
    ]) {
      expect(sqlResultGridSaveEnabled(sql, ["id", "name"], ["id"]), sql).toBe(
        true,
      );
    }
  });

  it("matches the PK gate case-insensitively (#2087 review)", () => {
    // The apply path lowercases identifiers; a driver-cased result
    // column must not disable Save.
    expect(sqlResultGridSaveEnabled("SELECT ID FROM t", ["ID"], ["id"])).toBe(
      true,
    );
    expect(sqlResultGridSaveEnabled("SELECT * FROM t", ["Name"], ["id"])).toBe(
      false,
    );
  });

  it("a composite key needs every column (#1772)", () => {
    expect(
      sqlResultGridSaveEnabled("SELECT a, name FROM t", ["a", "name"], ["a", "b"]),
    ).toBe(false);
    expect(
      sqlResultGridSaveEnabled(
        "SELECT a, b, name FROM t",
        ["a", "b", "name"],
        ["a", "b"],
      ),
    ).toBe(true);
  });

  it("is false for JOIN and comma FROM", () => {
    expect(
      sqlResultGridSaveEnabled(
        "SELECT * FROM a JOIN b ON a.id = b.id",
        ["id"],
        ["id"],
      ),
    ).toBe(false);
    expect(sqlResultGridSaveEnabled("SELECT * FROM a, b", ["id"], ["id"])).toBe(
      false,
    );
  });

  it("is false when the PK is missing from the result or empty", () => {
    expect(
      sqlResultGridSaveEnabled("SELECT name FROM public.t", ["name"], ["id"]),
    ).toBe(false);
    expect(
      sqlResultGridSaveEnabled("SELECT * FROM public.t", ["id", "name"], []),
    ).toBe(false);
  });
});