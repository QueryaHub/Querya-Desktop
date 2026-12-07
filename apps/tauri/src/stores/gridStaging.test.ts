import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { useGridStagingStore } from "./gridStaging";

describe("useGridStagingStore", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("attaches baseline and tracks dirty cell markers", () => {
    const store = useGridStagingStore();
    store.attachFromQuery(
      ["id", "name"],
      [
        ["1", "Alice"],
        ["2", "Bob"],
      ],
    );
    expect(store.isDirty).toBe(false);
    expect(store.cellStatus(0, 1)).toBe("clean");

    store.setCell(0, 1, "Alice Cooper");
    expect(store.isDirty).toBe(true);
    expect(store.changeCount).toBe(1);
    expect(store.cellStatus(0, 1)).toBe("modified");
    expect(store.rowStatus(0)).toBe("modified");
    expect(store.getCellValue(0, 1)).toBe("Alice Cooper");
    expect(store.effectiveRows()[0]?.[1]).toBe("Alice Cooper");
  });

  it("replaceBaseline clears prior edits", () => {
    const store = useGridStagingStore();
    store.attachFromQuery(["id"], [["1"]]);
    store.setCell(0, 0, "9");
    expect(store.isDirty).toBe(true);
    store.attachFromQuery(["id"], [["2"]]);
    expect(store.isDirty).toBe(false);
    expect(store.getCellValue(0, 0)).toBe("2");
  });

  /// #2045: unedited rows are shared with the baseline (copy-on-write),
  /// the edited row is cloned; the lazy baseline materializes on first edit.
  it("effectiveRows copies only edited rows (COW)", () => {
    const store = useGridStagingStore();
    store.attachFromQuery(
      ["id", "name"],
      [
        ["1", "Alice"],
        ["2", "Bob"],
      ],
    );
    const before = store.effectiveRows();
    store.setCell(0, 1, "Alice Cooper");
    const after = store.effectiveRows();
    expect(after[0]).not.toBe(before[0]); // edited row is cloned
    expect(after[1]).toBe(before[1]); // unedited row is shared
    expect(after[0]?.[1]).toBe("Alice Cooper");
    expect(after[1]?.[1]).toBe("Bob");
  });

  it("revertAll discards dirty markers", () => {
    const store = useGridStagingStore();
    store.setTarget({
      connectionId: "c1",
      tableName: "users",
      primaryKeys: ["id"],
    });
    store.attachFromQuery(["id", "name"], [["1", "A"]]);
    store.setCell(0, 1, "B");
    expect(store.isDirty).toBe(true);
    expect(store.canApply).toBe(true);
    store.revertAll();
    expect(store.isDirty).toBe(false);
    expect(store.getCellValue(0, 1)).toBe("A");
  });
});
