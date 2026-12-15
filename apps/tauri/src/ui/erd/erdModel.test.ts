/**
 * #2093: the saved-layout document and its pure operations — the codec
 * round-trip, the pruning, the group/note rules and the Markdown-light
 * parser (erd_saved_layout / erd_group_ops / erd_note_ops / erd_note_text
 * parity).
 */
import { describe, expect, it } from "vitest";
import type { ErdSchema } from "../../api/connection";
import {
  addTablesToGroup,
  createNote,
  decodeLayout,
  encodeLayout,
  emptyLayout,
  erdSchemaGroups,
  erdSchemaSlot,
  type ErdNoteDoc,
  groupOf,
  keepOnly,
  matchTables,
  moveNote,
  nextIdNumber,
  nextNameNumber,
  nextNoteId,
  parseErdNote,
  resizeNote,
  ungroupTables,
  visibleOf,
  viewAsLayout,
  withNewGroup,
  withSavedPositions,
  withViews,
} from "./erdModel";

const fixture: ErdSchema = {
  tables: [
    {
      name: "sales.orders",
      columns: [
        { name: "id", dataType: "int", isPrimaryKey: true, isForeignKey: false, isNullable: false },
        { name: "user_id", dataType: "int", isPrimaryKey: false, isForeignKey: true, isNullable: true },
        { name: "note", dataType: "text", isPrimaryKey: false, isForeignKey: false, isNullable: true },
      ],
    },
    {
      name: "sales.users",
      columns: [
        { name: "id", dataType: "int", isPrimaryKey: true, isForeignKey: false, isNullable: false },
      ],
    },
    {
      name: "local",
      columns: [
        { name: "id", dataType: "int", isPrimaryKey: true, isForeignKey: false, isNullable: false },
      ],
    },
  ],
  relations: [
    { fromTable: "sales.orders", fromColumn: "user_id", toTable: "sales.users", toColumn: "id" },
  ],
};

function sampleLayout() {
  return {
    positions: { "sales.orders": { x: 10.04, y: 20.06 }, local: { x: 0, y: 0 } },
    collapsed: ["sales.users"],
    hidden: [],
    detail: "keys" as const,
    scale: 0.8,
    translation: { x: -5.5, y: 3.25 },
    headerColors: { local: "type3" },
    groups: [
      { id: "g1", name: "Sales", color: "type1", note: "the sales schema", tables: ["sales.orders"] },
    ],
    notes: [
      { id: "n1", text: "**watch** out", x: 4, y: 6, width: 200, height: 110, color: "type2", attachedTo: "local" },
    ],
    views: [
      {
        id: "v1",
        name: "Keys only",
        tables: ["sales.users"],
        layout: {
          ...emptyLayout(),
          positions: { "sales.users": { x: 1, y: 2 } },
          detail: "keys" as const,
        },
      },
    ],
    activeView: "v1",
  };
}

describe("the v1 document codec", () => {
  it("round-trips every field", () => {
    const doc = sampleLayout();
    const back = decodeLayout(encodeLayout(doc))!;
    expect(back.positions["sales.orders"]).toEqual({ x: 10, y: 20.1 });
    expect(back.collapsed).toEqual(["sales.users"]);
    expect(back.detail).toBe("keys");
    expect(back.scale).toBe(0.8);
    expect(back.translation).toEqual({ x: -5.5, y: 3.3 });
    expect(back.headerColors).toEqual({ local: "type3" });
    expect(back.groups).toEqual(doc.groups);
    expect(back.notes).toEqual(doc.notes);
    expect(back.views[0]!.name).toBe("Keys only");
    expect(back.activeView).toBe("v1");
  });

  it("drops garbage: unknown colours, empty groups, a missing id", () => {
    const json = {
      v: 1,
      positions: { a: [1, 2], bad: [1], worse: "no" },
      headerColors: { a: "type9", b: "type2" },
      groups: [
        { id: "", name: "x", color: "type1", tables: ["a"] },
        { id: "g1", name: " ", color: "type1", tables: ["a"] },
        { id: "g2", name: "ok", color: "nope", tables: ["a"] },
      ],
      notes: [{ id: "n1", text: "t", x: 0, y: 0 }],
      activeView: "ghost",
    };
    const doc = decodeLayout(JSON.stringify(json))!;
    expect(Object.keys(doc.positions)).toEqual(["a"]);
    expect(doc.headerColors).toEqual({ b: "type2" });
    expect(doc.groups).toEqual([]);
    expect(doc.notes).toHaveLength(1);
    expect(doc.activeView).toBeNull();
  });

  it("a table in two groups keeps the first (#1282 fromJson rule)", () => {
    const doc = decodeLayout(
      JSON.stringify({
        positions: {},
        groups: [
          { id: "g1", name: "A", color: "type1", tables: ["x", "y"] },
          { id: "g2", name: "B", color: "type2", tables: ["y", "z"] },
        ],
      }),
    )!;
    expect(doc.groups[0]!.tables).toEqual(["x", "y"]);
    expect(doc.groups[1]!.tables).toEqual(["z"]);
  });

  it("decoding garbage yields null, never a throw", () => {
    expect(decodeLayout("not json")).toBeNull();
    expect(decodeLayout("[]")).toBeNull();
  });
});

describe("keepOnly", () => {
  it("prunes positions, colours, group tables and view tables; orphans notes", () => {
    const doc = sampleLayout();
    const kept = keepOnly(doc, new Set(["sales.orders", "sales.users"]));
    expect(Object.keys(kept.positions)).toEqual(["sales.orders"]);
    expect(kept.headerColors).toEqual({});
    expect(kept.groups[0]!.tables).toEqual(["sales.orders"]);
    // The note of the gone `local` stays, unattached.
    expect(kept.notes[0]!.attachedTo).toBeNull();
    // A dropped table leaves the view that listed it.
    const withLocal = sampleLayout();
    withLocal.views[0]!.tables = ["sales.users", "local"];
    const kept2 = keepOnly(withLocal, new Set(["sales.orders", "sales.users"]));
    expect(kept2.views[0]!.tables).toEqual(["sales.users"]);
    expect(kept.views[0]!.tables).toEqual(["sales.users"]);
  });

  it("drops a group whose last table is gone", () => {
    const kept = keepOnly(sampleLayout(), new Set(["sales.users"]));
    expect(kept.groups).toEqual([]);
  });
});

describe("group ops", () => {
  it("groupOf finds the holder", () => {
    const groups = withNewGroup([], new Set(["a"]), ["a", "b"], "G");
    expect(groupOf(groups, "a")?.name).toBe("G");
    expect(groupOf(groups, "b")).toBeNull();
  });

  it("a new group takes its tables out of the others and picks g<n>/colour", () => {
    const first = withNewGroup([], new Set(["a"]), ["a", "b"], "G");
    const second = withNewGroup(first, new Set(["b"]), ["a", "b"], "H");
    expect(nextIdNumber(second)).toBe(3);
    expect(second[0]!.tables).toEqual(["a"]);
    expect(second[1]!.tables).toEqual(["b"]);
    expect(second[1]!.color).toBe("type2");
    expect(groupOf(second, "b")!.id).toBe("g2");
  });

  it("ungroupTables empties a group when its last table goes", () => {
    const groups = withNewGroup([], new Set(["a"]), ["a"], "G");
    expect(ungroupTables(groups, new Set(["a"]))).toEqual([]);
  });

  it("addTablesToGroup moves a table between groups", () => {
    const one = withNewGroup([], new Set(["a", "b"]), ["a", "b"], "G");
    const two = withNewGroup(one, new Set(["c"]), ["a", "b", "c"], "H");
    const moved = addTablesToGroup(two, "g1", new Set(["c"]));
    expect(groupOf(moved, "c")!.id).toBe("g1");
    // g2 loses its only table and goes with it.
    expect(moved).toHaveLength(1);
    expect(moved[0]!.tables).toEqual(["a", "b", "c"]);
  });

  it("nextNameNumber skips a taken name", () => {
    const groups = withNewGroup([], new Set(["a"]), ["a"], "Group 2");
    expect(nextNameNumber(groups)).toBe(3);
  });
});

describe("note ops", () => {
  it("the next id is the first free n<number>", () => {
    const taken = [
      { id: "n1" },
      { id: "n3" },
    ] as ErdNoteDoc[];
    expect(nextNoteId(taken)).toBe("n2");
    expect(nextNoteId([])).toBe("n1");
  });

  it("create centres the note but keeps it on the canvas", () => {
    const note = createNote([], "hi", { x: 2, y: 3 });
    expect(note.x).toBe(8);
    expect(note.y).toBe(8);
  });

  it("move and resize divide the screen delta by the zoom, honour the floor", () => {
    const note = createNote([], "hi", { x: 500, y: 500 });
    const moved = moveNote(note, { x: 40, y: -20 }, 2);
    expect(moved.x).toBe(note.x + 20);
    expect(moved.y).toBe(note.y - 10);
    const resized = resizeNote(
      { ...note, width: 130, height: 70 },
      { x: -50, y: -50 },
      1,
    );
    expect(resized.width).toBe(120);
    expect(resized.height).toBe(60);
  });
});

describe("Markdown-light note text", () => {
  it("splits bold runs and bullets; keeps an unclosed ** as typed", () => {
    expect(parseErdNote("a **b** c")).toEqual([
      {
        bullet: false,
        runs: [
          { text: "a ", bold: false },
          { text: "b", bold: true },
          { text: " c", bold: false },
        ],
      },
    ]);
    expect(parseErdNote("- item")[0]).toMatchObject({ bullet: true });
    expect(parseErdNote("* star")[0]).toMatchObject({ bullet: true });
    const unclosed = parseErdNote("**oops")[0]!;
    expect(unclosed.runs).toEqual([{ text: "**oops", bold: false }]);
  });
});

describe("schema groups, search and visibility", () => {
  it("erdSchemaSlot is stable per schema; erdSchemaGroups frames the free tables", () => {
    expect(erdSchemaSlot("sales")).toBe(erdSchemaSlot("sales"));
    const groups = erdSchemaGroups(
      ["sales.orders", "sales.users", "local"],
      [{ id: "g1", name: "A", color: "type1", tables: ["sales.users"] }],
    );
    // Two schemas (sales + the current one) — only sales gets a frame, and
    // only for the tables no group holds.
    expect(groups).toHaveLength(1);
    expect(groups[0]!.id).toBe("schema:sales");
    expect(groups[0]!.tables).toEqual(["sales.orders"]);
  });

  it("a single-schema diagram gets no schema groups", () => {
    expect(erdSchemaGroups(["a", "b"], [])).toEqual([]);
  });

  it("matchTables filters by substring, capped at 8", () => {
    const many: ErdSchema = {
      tables: Array.from({ length: 12 }, (_, i) => ({
        name: `order_${i}`,
        columns: [],
      })),
      relations: [],
    };
    expect(matchTables(many, "ORDER_3").map((t) => t.name)).toEqual(["order_3"]);
    expect(matchTables(many, "order", 8)).toHaveLength(8);
  });

  it("visibleOf hides, cuts to keys and empties collapsed cards", () => {
    const all = visibleOf(fixture, {
      hidden: new Set(),
      collapsed: new Set(),
      detail: "all",
    });
    expect(all.tables[0]!.columns).toHaveLength(3);
    const keys = visibleOf(fixture, {
      hidden: new Set(["local"]),
      collapsed: new Set(),
      detail: "keys",
    });
    expect(keys.tables.map((t) => t.name)).toEqual(["sales.orders", "sales.users"]);
    expect(keys.tables[0]!.columns.map((c) => c.name)).toEqual(["id", "user_id"]);
    expect(keys.relations).toHaveLength(1);
    const names = visibleOf(fixture, {
      hidden: new Set(),
      collapsed: new Set(),
      detail: "names",
    });
    expect(names.tables[0]!.columns).toEqual([]);
    const collapsed = visibleOf(fixture, {
      hidden: new Set(),
      collapsed: new Set(["sales.orders"]),
      detail: "all",
    });
    expect(collapsed.tables[0]!.columns).toEqual([]);
    // A relation to a hidden table goes with it.
    const hid = visibleOf(fixture, {
      hidden: new Set(["sales.users"]),
      collapsed: new Set(),
      detail: "all",
    });
    expect(hid.relations).toEqual([]);
  });
});

describe("withSavedPositions", () => {
  it("saved positions win; new tables shift right of them", () => {
    const computed = { a: { x: 0, y: 0 }, b: { x: 300, y: 0 }, c: { x: 600, y: 0 } };
    const sizes = { a: { x: 200, y: 100 }, b: { x: 200, y: 100 }, c: { x: 200, y: 100 } };
    const out = withSavedPositions(computed, sizes, { a: { x: 50, y: 60 } });
    expect(out.a).toEqual({ x: 50, y: 60 });
    // b and c are unsaved: shifted right of a's saved card + layerGap.
    expect(out.b!.x - computed.b!.x).toBe(50 + 200 + 110 - 300);
    expect(out.c!.y).toBe(0);
  });

  it("no saved positions → the computed layout stands", () => {
    const computed = { a: { x: 1, y: 2 } };
    expect(withSavedPositions(computed, {}, null)).toEqual(computed);
  });
});

describe("views", () => {
  it("viewAsLayout hides everything the view does not list", () => {
    const doc = sampleLayout();
    const state = viewAsLayout(doc.views[0]!, ["sales.orders", "sales.users", "local"], {
      local: "type3",
    });
    expect(state.hidden).toEqual(["sales.orders", "local"]);
    expect(state.positions).toEqual(doc.views[0]!.layout.positions);
    // Header colours belong to the diagram, not to a view.
    expect(state.headerColors).toEqual({ local: "type3" });
  });

  it("withViews swaps the views and the colours", () => {
    const doc = emptyLayout();
    const next = withViews(doc, doc.views, "v9", { a: "type5" });
    expect(next.activeView).toBe("v9");
    expect(next.headerColors).toEqual({ a: "type5" });
  });
});