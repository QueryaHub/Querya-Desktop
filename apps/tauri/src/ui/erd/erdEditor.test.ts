/**
 * #2093: the editor rules — marks, density, groups, notes and the saved-view
 * flow (capture / stateOfView / addViewFromCurrent), the ErdViewController +
 * the view-switching half of erd_view.dart as plain methods.
 */
import { describe, expect, it } from "vitest";
import { ErdEditor } from "./erdEditor";
import { decodeLayout, encodeLayout, emptyLayout } from "./erdModel";

function schema(tables: string[]) {
  return {
    tables: tables.map((name) => ({
      name,
      columns: [{ name: "id", dataType: "int", isPrimaryKey: true, isForeignKey: false, isNullable: false }],
    })),
    relations: [],
  };
}

describe("marks and density", () => {
  it("toggleMarked adds and removes; hide drops the mark", () => {
    const e = new ErdEditor();
    e.toggleMarked("a");
    e.toggleMarked("b");
    expect([...e.marked].sort()).toEqual(["a", "b"]);
    e.toggleMarked("a");
    expect([...e.marked]).toEqual(["b"]);
    e.hide("b");
    expect(e.hidden.has("b")).toBe(true);
    expect(e.marked.has("b")).toBe(false);
  });

  it("createGroup takes the marked tables and clears the marks", () => {
    const e = new ErdEditor();
    e.toggleMarked("a");
    e.toggleMarked("b");
    const id = e.createGroup(new Set(["a", "b"]), ["a", "b", "c"], "G");
    expect(id).toBe("g1");
    expect(e.groups[0]!.tables).toEqual(["a", "b"]);
    expect(e.marked.size).toBe(0);
  });

  it("applyState replaces the state, keeping the colours when asked", () => {
    const e = new ErdEditor();
    e.setHeaderColor("a", "type1");
    const doc = emptyLayout();
    doc.collapsed = ["a"];
    doc.groups = [{ id: "g1", name: "G", color: "type2", tables: ["a"] }];
    doc.headerColors = { b: "type3" };
    e.applyState(doc, true);
    expect(e.collapsed.has("a")).toBe(true);
    expect(e.groups).toHaveLength(1);
    expect(e.headerColors.get("b")).toBe("type3");
    expect(e.headerColors.has("a")).toBe(false);
    e.applyState(doc, false);
    expect(e.headerColors.get("b")).toBe("type3");
  });
});

describe("the saved-view flow", () => {
  it("capture writes to base without a view and to the view with one", () => {
    const e = new ErdEditor();
    const snap = { ...emptyLayout(), positions: { a: { x: 1, y: 2 } } };
    e.capture(snap, ["a"]);
    expect(e.base.positions).toEqual({ a: { x: 1, y: 2 } });
    const id = e.addViewFromCurrent("V", snap, ["a"]);
    expect(e.activeView).toBe(id);
    const snap2 = { ...emptyLayout(), positions: { a: { x: 9, y: 9 } } };
    e.capture(snap2, ["a"]);
    expect(e.views[0]!.layout.positions).toEqual({ a: { x: 9, y: 9 } });
    expect(e.base.positions).toEqual({ a: { x: 1, y: 2 } });
  });

  it("a new view moves the hand-hidden tables into it (showingAll)", () => {
    const e = new ErdEditor();
    e.hidden.add("b");
    const snap = emptyLayout();
    e.addViewFromCurrent("V", snap, ["a", "b"]);
    // All tables shows every table once the hidden ones went into a view.
    expect(e.base.hidden).toEqual([]);
    expect(e.views[0]!.tables).toEqual(["a"]);
  });

  it("stateOfView hides what the view does not list", () => {
    const e = new ErdEditor();
    e.views = [
      {
        id: "v1",
        name: "V",
        tables: ["a"],
        layout: { ...emptyLayout(), positions: { a: { x: 0, y: 0 } } },
      },
    ];
    const state = e.stateOfView("v1", ["a", "b"])!;
    expect(state.hidden).toEqual(["b"]);
    expect(e.stateOfView(null, ["a", "b"])).toBe(e.base);
  });

  it("rename and remove the active view", () => {
    const e = new ErdEditor();
    e.views = [{ id: "v1", name: "V", tables: [], layout: emptyLayout() }];
    expect(e.renameView("v1", "W")).toBe(true);
    expect(e.views[0]!.name).toBe("W");
    e.removeView("v1");
    expect(e.views).toEqual([]);
  });

  it("toStore carries the base with the views and the live colours", () => {
    const e = new ErdEditor();
    e.setHeaderColor("a", "type4");
    e.views = [{ id: "v1", name: "V", tables: ["a"], layout: emptyLayout() }];
    e.activeView = "v1";
    const doc = e.toStore();
    expect(doc.activeView).toBe("v1");
    expect(doc.headerColors).toEqual({ a: "type4" });
    expect(doc.views).toHaveLength(1);
  });

  it("load restores the base, the views and the state the view holds", () => {
    const e = new ErdEditor();
    const doc = emptyLayout();
    doc.positions = { a: { x: 3, y: 4 } };
    doc.views = [
      { id: "v1", name: "V", tables: ["a"], layout: { ...emptyLayout(), detail: "keys" } },
    ];
    doc.activeView = "v1";
    const state = e.load(decodeLayout(encodeLayout(doc))!, ["a"]);
    expect(e.base.positions).toEqual({ a: { x: 3, y: 4 } });
    expect(e.activeView).toBe("v1");
    // The view's own state is what shows: `keys` density.
    expect(state.detail).toBe("keys");
  });
});

describe("notes", () => {
  it("followTables moves the attached notes by the table delta", () => {
    const e = new ErdEditor();
    e.addNote({
      id: "n1",
      text: "t",
      x: 10,
      y: 10,
      width: 200,
      height: 110,
      color: null,
      attachedTo: "a",
    });
    e.followTables({ a: { x: 0, y: 0 } }, { a: { x: 50, y: -20 } });
    expect(e.notes[0]!.x).toBe(60);
    expect(e.notes[0]!.y).toBe(-10);
  });

  it("deleteNote drops it", () => {
    const e = new ErdEditor();
    e.addNote({ id: "n1", text: "", x: 0, y: 0, width: 200, height: 110 });
    e.deleteNote("n1");
    expect(e.notes).toEqual([]);
  });
});

describe("groups", () => {
  it("allGroups appends the schema frames of the free tables", () => {
    const e = new ErdEditor();
    e.groups = [
      { id: "g1", name: "G", color: "type1", tables: ["sales.a"] },
    ];
    const all = e.allGroups(schema(["sales.a", "sales.b", "local"]));
    const frame = all.find((g) => g.id === "schema:sales")!;
    expect(frame.tables).toEqual(["sales.b"]);
  });

  it("ungroup and removeFromGroup", () => {
    const e = new ErdEditor();
    e.groups = [
      { id: "g1", name: "G", color: "type1", tables: ["a", "b"] },
      { id: "g2", name: "H", color: "type2", tables: ["c"] },
    ];
    e.removeFromGroup("a");
    expect(e.groups[0]!.tables).toEqual(["b"]);
    e.ungroup("g2");
    expect(e.groups.map((g) => g.id)).toEqual(["g1"]);
  });
});