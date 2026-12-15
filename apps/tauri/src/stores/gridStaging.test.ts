import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sshTunnelList } from "../api/sshTunnel";
import { useGridStagingStore } from "./gridStaging";
import { useConnectionsStore } from "./connections";
import { useDmlPreviewStore } from "./dmlPreview";
import type { StagingApplyRequest, StagingPreview } from "../api/staging";

/* #2577: the liveness probe — only sshTunnelList is stubbed; the rest of
   the module stays real for the connections store. */
vi.mock("../api/sshTunnel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/sshTunnel")>()),
  sshTunnelList: vi.fn(),
}));

/* #2087: the preview wire — the stub plan and the apply log. Referenced
   inside the mock's call bodies only (TDZ-safe at hoisted-factory time). */
const PLAN: StagingPreview = {
  dialect: "sqlite",
  tableName: "users",
  schema: null,
  statements: [
    {
      mutationType: "update",
      sql: `UPDATE "users" SET "name" = 'B' WHERE "id" = 1`,
      description: "Update row 1",
    },
  ],
  hasPrimaryKey: true,
  transactionSql: `BEGIN;\nUPDATE "users" SET "name" = 'B' WHERE "id" = 1;\nCOMMIT;\n`,
};

const applyRequests: Partial<StagingApplyRequest>[] = [];
let applyFails = false;
let previewFails = false;
let applyRows = 1;
let applyUnmatched = 0;

vi.mock("../api/staging", () => ({
  dbApplyStaging: vi.fn(async (req: StagingApplyRequest) => {
    applyRequests.push(req);
    if (applyFails) throw new Error("apply exploded");
    return {
      statementsApplied: 1,
      rowsAffected: applyRows,
      unmatchedStatements: applyUnmatched,
    };
  }),
  dbPreviewStaging: vi.fn(async () => {
    if (previewFails) throw new Error("preview exploded");
    return PLAN;
  }),
}));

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

/* #2087: the reviewed apply — preview plan → dialog → the EDITED script
   ships; a failure keeps the dialog open with the buffer intact. */
describe("useGridStagingStore.applyChangesReviewed (#2087)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    applyRequests.length = 0;
    applyFails = false;
    previewFails = false;
    applyRows = 1;
    applyUnmatched = 0;
  });

  function dirtyStore() {
    const store = useGridStagingStore();
    store.setTarget({
      connectionId: "c1",
      tableName: "users",
      primaryKeys: ["id"],
    });
    store.attachFromQuery(["id", "name"], [["1", "A"]]);
    store.setCell(0, 1, "B");
    return store;
  }

  /** Let the flow reach the preview dialog await. */
  async function untilDialog() {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 0));
      if (useDmlPreviewStore().request != null) return;
    }
    throw new Error("the preview dialog never opened");
  }

  it("previews, applies the EDITED script and clears the buffer", async () => {
    const store = dirtyStore();
    const p = store.applyChangesReviewed();
    await untilDialog();
    const dlg = useDmlPreviewStore();
    // toEqual, not toBe: pinia's deep reactivity wraps the plan in a proxy.
    expect(dlg.request?.plan).toEqual(PLAN);

    const edited =
      'BEGIN;\nUPDATE "users" SET "name" = \'BB\' WHERE "id" = 1;\nCOMMIT;\n';
    await dlg.confirm(edited);

    expect(await p).toBe(1);
    expect(dlg.request).toBeNull();
    const req = applyRequests[0]!;
    expect(req.scriptStatements).toEqual([
      `UPDATE "users" SET "name" = 'BB' WHERE "id" = 1`,
    ]);
    // The structured snapshot still rides along (the plan wire's fields).
    expect(req.modifiedCells).toEqual([{ row: 0, col: 1, value: "B" }]);
    expect(req.connectionId).toBe("c1");
    expect(req.tableName).toBe("users");
    expect(store.isDirty).toBe(false);
  });

  it("an apply failure keeps the dialog open with the error", async () => {
    applyFails = true;
    const store = dirtyStore();
    const p = store.applyChangesReviewed();
    await untilDialog();
    const dlg = useDmlPreviewStore();
    await dlg.confirm(`UPDATE "users" SET "name" = 'Z' WHERE "id" = 1`);
    expect(dlg.request?.error).toContain("apply exploded");
    expect(dlg.request).not.toBeNull(); // still open
    expect(store.isDirty).toBe(true); // buffer intact
    dlg.settle(false);
    expect(await p).toBeNull();
  });

  it("bumps appliedCount only on a successful apply (#2539)", async () => {
    const store = dirtyStore();
    const p = store.applyChangesReviewed();
    await untilDialog();
    const dlg = useDmlPreviewStore();
    applyFails = true;
    await dlg.confirm(`UPDATE "users" SET "name" = 'Z' WHERE "id" = 1`);
    expect(store.appliedCount).toBe(0); // failure — no reload token
    applyFails = false;
    await dlg.confirm(`UPDATE "users" SET "name" = 'B' WHERE "id" = 1`);
    expect(await p).toBe(1);
    expect(store.appliedCount).toBe(1); // success — the reload signal fires
  });

  it("a 0-row match keeps the buffer and reports (#2545)", async () => {
    applyRows = 0;
    applyUnmatched = 1;
    const store = dirtyStore();
    const p = store.applyChangesReviewed();
    await untilDialog();
    const dlg = useDmlPreviewStore();
    await dlg.confirm(`UPDATE "users" SET "name" = 'B' WHERE "id" = 1`);
    expect(dlg.request?.error).toContain("matched no rows");
    expect(store.isDirty).toBe(true); // the edits survive, buffer NOT wiped
    dlg.settle(false);
    expect(await p).toBeNull();
  });

  it("a partial miss — sum > 0 but a statement matched 0 — keeps the buffer (#2545 review)", async () => {
    applyRows = 1;
    applyUnmatched = 1; // one concurrent miss among several statements
    const store = dirtyStore();
    const p = store.applyChangesReviewed();
    await untilDialog();
    const dlg = useDmlPreviewStore();
    await dlg.confirm(`UPDATE "users" SET "name" = 'B' WHERE "id" = 1`);
    expect(dlg.request?.error).toContain("matched no rows");
    expect(store.isDirty).toBe(true);
    dlg.settle(false);
    expect(await p).toBeNull();
  });

  it("an emptied script reports without applying", async () => {
    const store = dirtyStore();
    const p = store.applyChangesReviewed();
    await untilDialog();
    const dlg = useDmlPreviewStore();
    await dlg.confirm("BEGIN;\nCOMMIT;\n");
    expect(dlg.request?.error).toContain("nothing to apply");
    expect(applyRequests).toHaveLength(0);
    expect(store.isDirty).toBe(true);
    dlg.settle(false);
    expect(await p).toBeNull();
  });

  it("cancel applies nothing and keeps the buffer", async () => {
    const store = dirtyStore();
    const p = store.applyChangesReviewed();
    await untilDialog();
    useDmlPreviewStore().settle(false);
    expect(await p).toBeNull();
    expect(store.isDirty).toBe(true);
    expect(applyRequests).toHaveLength(0);
    expect(store.appliedCount).toBe(0); // #2539: cancel fires no reload
  });

  it("a second request while the dialog is open no-ops", async () => {
    const store = dirtyStore();
    const p1 = store.applyChangesReviewed();
    await untilDialog();
    expect(await store.applyChangesReviewed()).toBeNull();
    useDmlPreviewStore().settle(true);
    await p1;
  });

  it("a preview failure surfaces as the apply error, no dialog", async () => {
    previewFails = true;
    const store = dirtyStore();
    expect(await store.applyChangesReviewed()).toBeNull();
    expect(store.applyError).toContain("preview exploded");
    expect(useDmlPreviewStore().request).toBeNull();
  });

  it("a clean buffer never opens the dialog", async () => {
    const store = useGridStagingStore();
    store.setTarget({
      connectionId: "c1",
      tableName: "users",
      primaryKeys: ["id"],
    });
    store.attachFromQuery(["id"], [["1"]]);
    expect(await store.applyChangesReviewed()).toBeNull();
    expect(useDmlPreviewStore().request).toBeNull();
  });

  /// #2471: a failed apply's error must not outlive the edit that would
  /// change the outcome — setCell / addRow / toggleDeleteSelected / a
  /// resolved PK target all retire it.
  it("edits retire a stale apply error", async () => {
    applyFails = true;
    const store = dirtyStore();
    expect(await store.applyChanges()).toBeNull();
    expect(store.applyError).toContain("apply exploded");

    store.setCell(0, 1, "C");
    expect(store.applyError).toBeNull();

    // The "Primary key required" path: a PK-less target fails the apply;
    // adding a row retires the voice.
    store.setTarget({
      connectionId: "c1",
      tableName: "users",
      primaryKeys: [],
    });
    expect(await store.applyChanges()).toBeNull();
    expect(store.applyError).toBe("Primary key required to save changes");
    store.addRow();
    expect(store.applyError).toBeNull();

    store.setTarget({
      connectionId: "c1",
      tableName: "users",
      primaryKeys: [],
    });
    expect(await store.applyChanges()).toBeNull();
    store.selectedRowIndex = 0;
    store.toggleDeleteSelected();
    expect(store.applyError).toBeNull();
    applyFails = false;
  });
});

/* #2577: the apply family — a tunnel that died mid-apply un-marks the row
   and its error text replaces the opaque driver failure. One
   representative per family; the sibling call-sites share the shape. */
describe("gridStaging tunnel-death surfacing (#2577)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    applyFails = false;
    previewFails = false;
  });

  const DEAD_TUNNEL = {
    id: "t1",
    localHost: "127.0.0.1",
    localPort: 54321,
    remoteHost: "db.example.com",
    remotePort: 5432,
    dead: true,
    error: "session closed",
  };

  /** A dirty buffer on a row whose tunnel is dead in the registry. */
  function dirtyOnTunnelRow() {
    const conns = useConnectionsStore();
    conns.byId.set("c1", {
      id: "c1",
      name: "prod",
      driver: "postgres",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      connected: true,
      sshTunnelId: "t1",
    });
    vi.mocked(sshTunnelList).mockResolvedValue([DEAD_TUNNEL]);
    const store = useGridStagingStore();
    store.setTarget({
      connectionId: "c1",
      tableName: "users",
      primaryKeys: ["id"],
    });
    store.attachFromQuery(["id", "name"], [["1", "A"]]);
    store.setCell(0, 1, "B");
    return { conns, store };
  }

  it("applyChanges surfaces the tunnel death and un-marks the row", async () => {
    applyFails = true;
    const { conns, store } = dirtyOnTunnelRow();
    expect(await store.applyChanges()).toBeNull();
    expect(store.applyError).toBe("session closed");
    expect(conns.byId.get("c1")?.connected).toBe(false);
    expect(conns.byId.get("c1")?.sshTunnelId).toBeNull();
  });

  it("applyChangesReviewed's plan failure surfaces the tunnel death too", async () => {
    previewFails = true;
    const { conns, store } = dirtyOnTunnelRow();
    expect(await store.applyChangesReviewed()).toBeNull();
    expect(store.applyError).toBe("session closed");
    expect(conns.byId.get("c1")?.connected).toBe(false);
    expect(conns.byId.get("c1")?.sshTunnelId).toBeNull();
  });

  it("a retarget during the liveness await retires the stale apply error", async () => {
    applyFails = true;
    const { conns, store } = dirtyOnTunnelRow();
    // Freeze the liveness probe so the catch parks inside the await.
    let release: (() => void) | null = null;
    vi.mocked(sshTunnelList).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([DEAD_TUNNEL]);
        }),
    );
    const p = store.applyChanges();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // The user retargets the grid while the death check is in flight —
    // the un-marking still lands, the stale error paint does not.
    store.setTarget({
      connectionId: "c2",
      tableName: "users",
      primaryKeys: ["id"],
    });
    release!();
    expect(await p).toBeNull();
    expect(store.applyError).toBeNull();
    expect(conns.byId.get("c1")?.connected).toBe(false);
  });

  it("an edit during the liveness await retires the stale apply error", async () => {
    applyFails = true;
    const { store } = dirtyOnTunnelRow();
    let release: (() => void) | null = null;
    vi.mocked(sshTunnelList).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([DEAD_TUNNEL]);
        }),
    );
    const p = store.applyChanges();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // #2471's voice: an edit made while the death check is in flight
    // retires the apply error this run would have painted — the
    // retirement token skips the paint, the row un-marking still lands.
    store.setCell(0, 1, "C");
    release!();
    expect(await p).toBeNull();
    expect(store.applyError).toBeNull();
  });

  it("a re-baseline during the liveness await retires the stale apply error", async () => {
    applyFails = true;
    const { store } = dirtyOnTunnelRow();
    let release: (() => void) | null = null;
    vi.mocked(sshTunnelList).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([DEAD_TUNNEL]);
        }),
    );
    const p = store.applyChanges();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // A new query re-baselines the SAME buffer — the error retires
    // without the buffer revision moving (the review's fingerprint
    // differential): the store-level token is the guard's reference.
    store.attachFromQuery(["id", "name"], [["9", "Z"]]);
    release!();
    expect(await p).toBeNull();
    expect(store.applyError).toBeNull();
  });
});
