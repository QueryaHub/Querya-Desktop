import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

// #2033: two overlapping runs share one store — a stale channel (or a slow
// post-await continuation) must not feed the newer run's rows under its own
// columns, nor overwrite its status-bar writes.

interface FakeStream {
  sql: string;
  onEvent: (ev: QueryEvent) => void;
  resolve: () => void;
  reject: (e: unknown) => void;
  /** The `confirmed` flag the attempt carried (#2104 destructive retry). */
  confirmed: boolean;
}

type QueryEvent = import("../api/query").QueryEvent;

let streams: FakeStream[] = [];

vi.mock("../api/query", () => ({
  dbExecuteQuery: vi.fn(
    (
      _id: string,
      sql: string,
      onEvent: (ev: QueryEvent) => void,
      opts?: { confirmed?: boolean },
    ) =>
      new Promise<void>((resolve, reject) => {
        streams.push({
          sql,
          onEvent,
          resolve,
          reject,
          confirmed: opts?.confirmed === true,
        });
      }),
  ),
}));

vi.mock("../api/connection", () => ({
  asConnectionError: (e: unknown) =>
    typeof e === "object" &&
    e !== null &&
    (e as { kind?: string }).kind === "needs_confirmation"
      ? (e as { kind: "needs_confirmation"; message: string })
      : null,
  formatConnectionError: (e: unknown) =>
    e instanceof Error ? e.message : String(e),
}));

// The connections/nav stores only feed `run()` its target — stub them so the
// test does not have to drive the whole connect flow.
vi.mock("./connections", () => ({
  useConnectionsStore: () => ({
    byId: new Map([
      [
        "c1",
        { id: "c1", name: "test", driver: "postgres", mock: false },
      ],
    ]),
  }),
}));
vi.mock("./shellNav", () => ({
  useShellNavStore: () => ({ selectedConnectionId: "c1" }),
}));

import { useQueryResultStore } from "./queryResult";
import { useConfirmStore } from "./confirm";
import { useShellStatusStore } from "./shellStatus";

// The preferences store reads localStorage and touches document.documentElement
// at setup (its immediate watch); the node test env has neither.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};
(globalThis as Record<string, unknown>).document = {
  documentElement: { style: { setProperty: () => {} } },
};

const done = (rowCount: number, elapsedMs: number): QueryEvent => ({
  type: "done",
  row_count: rowCount,
  truncated: false,
  affected_rows: null,
  elapsed_ms: elapsedMs,
});

describe("queryResult generation token (#2033)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    streams = [];
  });

  it("drops events fed by a stale run while a newer run is live", async () => {
    const query = useQueryResultStore();

    const p1 = query.run("SELECT a");
    expect(streams).toHaveLength(1);
    streams[0].onEvent({ type: "columns", names: ["A1"] });
    streams[0].onEvent({ type: "rows", rows: [["ax"]], offset: 0 });

    // Second run: reset() bumps the generation; run 1's channel is still hot.
    const p2 = query.run("SELECT b");
    expect(streams).toHaveLength(2);
    streams[1].onEvent({ type: "columns", names: ["B1", "B2"] });
    streams[1].onEvent({
      type: "rows",
      rows: [
        ["by", "bz"],
        ["cy", "dz"],
      ],
      offset: 0,
    });

    // The stale channel keeps streaming — every event must be dropped.
    streams[0].onEvent({ type: "rows", rows: [["stale"]], offset: 1 });
    streams[0].onEvent(done(1, 9));

    expect(query.columns).toEqual(["B1", "B2"]);
    expect(query.rows).toEqual([
      ["by", "bz"],
      ["cy", "dz"],
    ]);
    // The stale rows event would have made it 3, the stale `done` would have
    // clobbered the count to 1 — neither may land.
    expect(query.rowCount).toBe(2);

    streams[1].onEvent(done(2, 7));
    streams[0].resolve();
    streams[1].resolve();
    await Promise.all([p1, p2]);

    expect(query.rowCount).toBe(2);
    expect(query.running).toBe(false);
  });

  it("a stale run does not overwrite the newer run's status bar", async () => {
    const query = useQueryResultStore();
    const status = useShellStatusStore();

    const p1 = query.run("SELECT a");
    const p2 = query.run("SELECT b");

    streams[1].onEvent({ type: "columns", names: ["B1"] });
    streams[1].onEvent({ type: "rows", rows: [["b"]], offset: 0 });
    streams[1].onEvent(done(1, 3));

    streams[0].onEvent(done(99, 9));

    // Resolve the stale run FIRST: its post-await block must skip the status
    // writes because the generation moved on.
    streams[0].resolve();
    streams[1].resolve();
    await Promise.all([p1, p2]);

    expect(status.statusMessage).toBe("1 rows · 1 cols · 3 ms");
    expect(query.running).toBe(false);
  });

  it("a stale run that rejects does not paint its error", async () => {
    const query = useQueryResultStore();
    const status = useShellStatusStore();

    const p1 = query.run("SELECT a");
    const p2 = query.run("SELECT b");

    streams[1].onEvent({ type: "columns", names: ["B1"] });
    streams[1].onEvent(done(0, 1));

    streams[0].reject(new Error("stale boom"));
    streams[1].resolve();
    await Promise.all([p1, p2]);

    expect(query.error).toBeNull();
    expect(status.statusMessage).toBe("0 rows · 1 cols · 1 ms");
  });
});
describe("destructive-run confirm dialog (#2104)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    streams = [];
  });

  /** Let run()'s promise chain reach the dialog await. */
  async function untilDialog() {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 0));
      if (useConfirmStore().request != null) return;
    }
    throw new Error("the confirm dialog never opened");
  }

  it("opens the dialog for a needs_confirmation and retries with confirmed", async () => {
    const query = useQueryResultStore();
    const dlg = useConfirmStore();

    const p = query.run("DROP TABLE users");
    expect(streams).toHaveLength(1);
    expect(streams[0].confirmed).toBe(false);
    streams[0].reject({
      kind: "needs_confirmation",
      message: 'DROP TABLE "users" requires confirmation.',
    });

    await untilDialog();
    expect(dlg.request?.title).toBe("Destructive statement");
    expect(dlg.request?.preview).toBe("DROP TABLE users");
    expect(dlg.request?.confirmLabel).toBe("Run anyway");
    dlg.settle(true);

    // The retry is a fresh attempt carrying confirmed: true.
    for (let i = 0; i < 20 && streams.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(streams).toHaveLength(2);
    expect(streams[1].confirmed).toBe(true);
    streams[1].resolve();
    await p;
  });

  it("a declined confirm cancels the run without a retry", async () => {
    const query = useQueryResultStore();
    const dlg = useConfirmStore();

    const p = query.run("DELETE FROM users");
    streams[0].reject({
      kind: "needs_confirmation",
      message: 'DELETE FROM "users" without WHERE requires confirmation.',
    });
    await untilDialog();
    dlg.settle(false);
    await p;

    expect(streams).toHaveLength(1);
    expect(query.error).toBe("Cancelled");
  });
});

/* The interruptible confirm (#2104): unlike the blocking window.confirm, a
   newer run can start while the dialog is open — the stale continuation must
   not paint its "Cancelled" over the live run (#2033 generation contract). */
describe("queryResult destructive confirm — superseded run", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    streams = [];
  });

  it("drops the stale Cancelled when a newer run owns the dialog", async () => {
    const query = useQueryResultStore();
    const dlg = useConfirmStore();
    const p1 = query.run("DROP TABLE a");
    streams[0].reject({
      kind: "needs_confirmation",
      message: 'DROP TABLE "a" requires confirmation.',
    });
    for (let i = 0; i < 20 && dlg.request == null; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(dlg.request).not.toBeNull();

    // A newer run takes over — its confirm() settles the stale request false.
    const p2 = query.run("DROP TABLE b");
    expect(streams).toHaveLength(2);
    streams[1].reject({
      kind: "needs_confirmation",
      message: 'DROP TABLE "b" requires confirmation.',
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(query.error).toBeNull(); // the stale run painted nothing

    for (let i = 0; i < 20 && dlg.request == null; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    dlg.settle(true);
    for (let i = 0; i < 20 && streams.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(streams).toHaveLength(3);
    expect(streams[2].confirmed).toBe(true);
    streams[2].resolve();
    await Promise.all([p1, p2]);
    expect(query.error).toBeNull();
  });
});
