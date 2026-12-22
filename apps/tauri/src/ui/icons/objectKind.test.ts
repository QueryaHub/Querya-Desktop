import { describe, expect, it } from "vitest";
import { connectionAsset } from "./registry";
import { iconForDriver, iconForObjectNode } from "./objectKind";

describe("iconForObjectNode", () => {
  it("maps relation kinds to Flutter QueryaIcons leaves", () => {
    expect(iconForObjectNode("table")).toBe("table");
    expect(iconForObjectNode("view")).toBe("view");
    expect(iconForObjectNode("materialized_view")).toBe("materializedView");
    expect(iconForObjectNode("schema")).toBe("schema");
  });

  it("maps the PG database level and tool rows (#2109 pg_tree parity)", () => {
    expect(iconForObjectNode("database")).toBe("database");
    expect(iconForObjectNode("extension")).toBe("extension");
    expect(iconForObjectNode("foreign_data")).toBe("network");
    /* #2109 review — the "Schemas (N)" group row uses Flutter's
     * schemasFolder glyph (querya_icons.dart:13, account_tree). */
    expect(iconForObjectNode("schemas")).toBe("schemas");
  });

  it("maps named schema folders to Flutter group icons", () => {
    expect(iconForObjectNode("folder", "Tables")).toBe("tableGroup");
    expect(iconForObjectNode("folder", "Materialized views")).toBe(
      "materializedViewGroup",
    );
    expect(iconForObjectNode("folder", "Triggers")).toBe("trigger");
    expect(iconForObjectNode("folder", "Other")).toBe("folder");
  });
});

describe("iconForDriver / connectionAsset", () => {
  it("uses Flutter connectionAsset PNGs for built-in drivers", () => {
    expect(connectionAsset("postgres")).toBe("/drivers/postgresql_icon.png");
    expect(connectionAsset("mysql")).toBe("/drivers/mysql_icon.png");
    expect(connectionAsset("redis")).toBe("/drivers/redis_icon.png");
    expect(connectionAsset("mongodb")).toBe("/drivers/mongodb_icon.png");
    expect(connectionAsset("sqlite")).toBeNull();
  });

  it("falls back to Flutter connectionIcon Material names", () => {
    expect(iconForDriver("postgres")).toBe("database");
    expect(iconForDriver("sqlite")).toBe("sqlite");
    expect(iconForDriver("mysql")).toBe("tableGroup");
    expect(iconForDriver("postgres", { mock: true })).toBe("demo");
  });
});
