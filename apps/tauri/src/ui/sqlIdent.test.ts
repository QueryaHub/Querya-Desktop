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
});