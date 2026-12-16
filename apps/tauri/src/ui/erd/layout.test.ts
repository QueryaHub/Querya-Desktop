import { describe, expect, it } from "vitest";
import type { ErdSchema } from "../../api/connection";
import {
  columnBadges,
  columnTip,
  frameCoversOthers,
  frameOf,
  gather,
  groupFrameNode,
  headerSlotFor,
  noteNode,
  schemaToFlow,
  widthOf,
} from "./layout";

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

  // #2704 m5: a CJK name is ~2× the width of the same-length Latin one.
  it("sizes CJK cards by glyph width, not code units (#2704 m5)", () => {
    const latin = {
      name: "aaaaaaaa",
      columns: [
        { name: "id", dataType: "INT", isPrimaryKey: true, isForeignKey: false, isNullable: false },
      ],
    };
    const cjk = {
      name: "表表表表表表表表",
      columns: [
        { name: "id", dataType: "INT", isPrimaryKey: true, isForeignKey: false, isNullable: false },
      ],
    };
    expect(widthOf(cjk)).toBeGreaterThan(widthOf(latin));
  });

  it("assigns one palette slot per schema (erdSchemaSlot)", () => {
    expect(headerSlotFor("users")).toBeNull();
    const a = headerSlotFor("sales.orders");
    expect(a).not.toBeNull();
    expect(a).toBeLessThan(5);
    expect(headerSlotFor("sales.items")).toBe(a);
  });

  it("a picked header colour wins over the schema's (#2093)", () => {
    const schemaSlot = headerSlotFor("sales.orders")!;
    const picked = headerSlotFor("sales.orders", { "sales.orders": "type3" })!;
    const type3 = 2; // HEADER_SLOTS.indexOf("type3")
    expect(picked).toBe(type3);
    expect(picked).not.toBe(schemaSlot);
  });
});

describe("schemaToFlow with a saved layout (#2093)", () => {
  it("saved positions win; unsaved tables shift right of them", () => {
    const { nodes, sizes } = schemaToFlow(fixture, {
      saved: { users: { x: 40, y: 60 } },
    });
    const users = nodes.find((n) => n.id === "users")!;
    expect(users.position).toEqual({ x: 40, y: 60 });
    const orders = nodes.find((n) => n.id === "orders")!;
    // The unsaved card is shifted right of the saved one + the layer gap.
    expect(orders.position.x).toBeGreaterThan(40 + sizes.users!.x);
  });

  it("carries the collapsed flag and the marked class", () => {
    const { nodes } = schemaToFlow(fixture, {
      collapsed: new Set(["users"]),
      marked: new Set(["orders"]),
    });
    const users = nodes.find((n) => n.id === "users")!;
    const orders = nodes.find((n) => n.id === "orders")!;
    expect(users.data?.collapsed).toBe(true);
    expect(orders.data?.collapsed).toBe(false);
    expect(orders.class).toBe("marked");
    expect(users.class).toBeUndefined();
  });
});

describe("group frames (#2093)", () => {
  const positions = {
    a: { x: 100, y: 100 },
    b: { x: 150, y: 300 },
    c: { x: 100, y: 400 },
  };
  const sizes = {
    a: { x: 200, y: 120 },
    b: { x: 200, y: 120 },
    c: { x: 200, y: 120 },
  };

  it("frameOf bounds the members with the padding and the title band", () => {
    const frame = frameOf(["a", "b"], positions, sizes)!;
    // a(100,100)+b(150,300): box l100 t100 r350 b420 → 12 px padding and
    // the 24 px title band around it.
    expect(frame).toEqual({ x: 88, y: 64, width: 274, height: 368 });
    // A table with no position does not extend the frame.
    expect(frameOf(["a", "ghost"], positions, sizes)).toEqual(
      frameOf(["a"], positions, sizes),
    );
    expect(frameOf(["ghost"], positions, sizes)).toBeNull();
  });

  it("frameCoversOthers flags a frame over a foreign card", () => {
    // b sits inside a→c's frame.
    expect(frameCoversOthers(["a", "c"], positions, sizes)).toBe(true);
    // A lone card's frame covers nobody.
    expect(frameCoversOthers(["a"], positions, sizes)).toBe(false);
  });

  it("gather packs the members into a block away from the others", () => {
    const moved = gather(["a", "b"], positions, sizes)!;
    // Two members: one row, reading order kept, gatherGapX (60) apart.
    expect(moved.a).toEqual({ x: 100, y: 100 });
    expect(moved.b).toEqual({ x: 360, y: 100 });
    // The gathered frame covers no other card now.
    const gathered = { ...positions, ...moved };
    expect(frameCoversOthers(["a", "b"], gathered, sizes)).toBe(false);
  });

  it("gather moves the block when every member spot is taken", () => {
    // c sits where both member frames would land, so the block goes right
    // of every other card: c.x + width + layerGap (ErdLayout.gather).
    const blocked = {
      a: { x: 100, y: 100 },
      b: { x: 200, y: 120 },
      c: { x: 300, y: 150 },
    };
    const moved = gather(["a", "b"], blocked, sizes)!;
    expect(moved.a).toEqual({ x: 300 + 200 + 110, y: 100 });
    expect(moved.b).toEqual({ x: 300 + 200 + 110 + 260, y: 100 });
  });

  it("groupFrameNode places the frame behind the cards", () => {
    const node = groupFrameNode(
      { id: "g1", name: "G", color: "type1", tables: ["a", "b"] },
      positions,
      sizes,
    )!;
    expect(node.type).toBe("erdGroupFrame");
    expect(node.id).toBe("frame-g1");
    expect(node.selectable).toBe(false);
    const frame = frameOf(["a", "b"], positions, sizes)!;
    expect(node.position).toEqual({ x: frame.x, y: frame.y });
    expect((node.style as { zIndex: string }).zIndex).toBe("0");
    // No member placed → no frame node.
    expect(
      groupFrameNode({ id: "g2", name: "H", color: "type1", tables: ["ghost"] }, positions, sizes),
    ).toBeNull();
    // The schema flag comes from the id prefix.
    expect(
      groupFrameNode(
        { id: "schema:sales", name: "sales", color: "type2", tables: ["a"] },
        positions,
        sizes,
      )!.data?.isSchema,
    ).toBe(true);
  });
});

describe("note nodes (#2093)", () => {
  it("carry the note document, the size and the top z-index", () => {
    const node = noteNode({
      id: "n1",
      text: "t",
      x: 30,
      y: 40,
      width: 200,
      height: 110,
      color: null,
      attachedTo: null,
    });
    expect(node.type).toBe("erdNote");
    expect(node.id).toBe("note-n1");
    expect(node.position).toEqual({ x: 30, y: 40 });
    expect((node.style as { width: string }).width).toBe("200px");
    expect((node.style as { zIndex: string }).zIndex).toBe("2");
  });
});

describe("column badges and tooltip (#2488)", () => {
  const enumCol = {
    name: "state",
    dataType: "order_state",
    isPrimaryKey: false,
    isForeignKey: false,
    isNullable: false,
    enumValues: ["new", "paid"],
    comment: "order state",
  };

  it("EN badge comes first, as ErdColumn.badges (#1277)", () => {
    expect(columnBadges(enumCol)).toEqual(["EN"]);
    expect(
      columnBadges({ ...enumCol, isUnique: true, isIdentity: true }),
    ).toEqual(["EN", "UQ", "AI"]);
    // No labels — no EN, the badge stays dead for plain columns.
    expect(columnBadges({ ...enumCol, enumValues: [] })).toEqual([]);
  });

  it("the card tooltip carries Values / Domain over / Note lines", () => {
    const tip = columnTip({
      ...enumCol,
      domainBase: "varchar(8)",
      isPrimaryKey: true,
      defaultValue: "'new'",
    });
    expect(tip).toContain("Values: new, paid");
    expect(tip).toContain("Domain over varchar(8)");
    expect(tip).toContain("Note: order state");
    expect(tip).toContain("Primary key");
    expect(tip).toContain("Default: 'new'");
    // A plain column has no enum/domain/note lines.
    const plain = columnTip({
      name: "id",
      dataType: "INTEGER",
      isPrimaryKey: true,
      isForeignKey: false,
      isNullable: false,
    });
    expect(plain).not.toContain("Values:");
    expect(plain).not.toContain("Domain over");
    expect(plain).not.toContain("Note:");
  });

  it("caps the tooltip's enum labels at 12 with a (+N more) tail", () => {
    const tip = columnTip({
      ...enumCol,
      enumValues: Array.from({ length: 14 }, (_, i) => `v${i}`),
    });
    expect(tip).toContain("Values: v0, v1");
    expect(tip).toContain("v11 (+2 more)");
    expect(tip).not.toContain("v12,");
  });
});
