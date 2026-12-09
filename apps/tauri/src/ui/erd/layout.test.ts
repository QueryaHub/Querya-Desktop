import { describe, expect, it } from "vitest";
import type { ErdSchema } from "../../api/connection";
import { headerSlotFor, schemaToFlow, widthOf } from "./layout";

const fixture: ErdSchema = {
  tables: [
    {
      name: "users",
      columns: [
        {
          name: "id",
          dataType: "INTEGER",
          isPrimaryKey: true,
          isForeignKey: false,
          isNullable: false,
        },
      ],
    },
    {
      name: "orders",
      columns: [
        {
          name: "id",
          dataType: "INTEGER",
          isPrimaryKey: true,
          isForeignKey: false,
          isNullable: false,
        },
        {
          name: "user_id",
          dataType: "INTEGER",
          isPrimaryKey: false,
          isForeignKey: true,
          isNullable: false,
        },
      ],
    },
  ],
  relations: [
    {
      fromTable: "orders",
      fromColumn: "user_id",
      toTable: "users",
      toColumn: "id",
    },
  ],
};

describe("schemaToFlow", () => {
  it("maps tables to erdTable nodes and FK edges", () => {
    const { nodes, edges } = schemaToFlow(fixture);
    expect(nodes).toHaveLength(2);
    expect(nodes.every((n) => n.type === "erdTable")).toBe(true);
    expect(nodes.map((n) => n.id).sort()).toEqual(["orders", "users"]);
    expect(edges).toHaveLength(1);
    expect(edges[0].source).toBe("users");
    expect(edges[0].target).toBe("orders");
    expect(Number.isFinite(nodes[0].position.x)).toBe(true);
    expect(Number.isFinite(nodes[0].position.y)).toBe(true);
  });

  it("sizes cards to content between 160 and 360 (ErdLayout.widthOf)", () => {
    const wide = {
      name: "order_items_archive",
      columns: [
        {
          name: "order_item_reference_identifier",
          dataType: "VARCHAR",
          isPrimaryKey: false,
          isForeignKey: false,
          isNullable: true,
          defaultValue: "x",
        },
      ],
    };
    const w = widthOf(wide);
    expect(w).toBeGreaterThanOrEqual(160);
    expect(w).toBeLessThanOrEqual(360);
    expect(widthOf(fixture.tables[0]!)).toBe(160);
  });

  it("assigns one palette slot per schema (erdSchemaSlot)", () => {
    expect(headerSlotFor("users")).toBeNull();
    const a = headerSlotFor("sales.orders");
    expect(a).not.toBeNull();
    expect(a).toBeLessThan(5);
    expect(headerSlotFor("sales.items")).toBe(a);
  });
});
