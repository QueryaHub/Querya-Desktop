import { describe, expect, it } from "vitest";
import { sqlIdent } from "./sqlIdent";

describe("sqlIdent", () => {
  it("backtick-quotes MySQL identifiers", () => {
    expect(sqlIdent("mysql", "users")).toBe("`users`");
    expect(sqlIdent("mysql", "my `db`")).toBe("`my ``db```");
  });

  it("double-quotes Postgres/SQLite identifiers", () => {
    expect(sqlIdent("postgres", "users")).toBe('"users"');
    expect(sqlIdent("postgres", 'we"ird')).toBe('"we""ird"');
    expect(sqlIdent("sqlite", "t")).toBe('"t"');
  });

  it("never emits a bare double-quoted name for mysql", () => {
    expect(sqlIdent("mysql", "x")).not.toContain('"');
  });

  it("gives a mysql-FAMILY extension driver backticks (#2485)", () => {
    // The driver id is opaque ("tidb"); the catalog-resolved family
    // says mysql, so the quoting axis follows the family, not the id.
    expect(sqlIdent("tidb", "users", "mysql")).toBe("`users`");
    expect(sqlIdent("tidb", 'my "db"', "mysql")).toBe('`my "db"`');
  });

  it("keeps a non-mysql family on ANSI double quotes (#2485)", () => {
    expect(sqlIdent("clickhouse", "users", "clickhouse")).toBe('"users"');
    expect(sqlIdent("clickhouse", 'we"ird', "clickhouse")).toBe('"we""ird"');
    // No family in the catalog → the driver id IS its own family.
    expect(sqlIdent("mariadb-ext", "t")).toBe('"t"');
  });
});