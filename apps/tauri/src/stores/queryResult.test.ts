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
  dbCancelQuery: vi.fn(async (_id: string) => true),
}));

/* #2087: the grid-schema fixture — table → PKs (or "error" to reject).
   Referenced inside the mock's call bodies only, so the TDZ of this
   module-level const is never an issue at hoisted-factory time. */
const gridSchemas = new Map<string, string[] | "error">();

vi.mock("../api/connection", () => ({
  asConnectionError: (e: unknown) =>
    typeof e === "object" &&
    e !== null &&
    (e as { kind?: string }).kind === "needs_confirmation"
      ? (e as { kind: "needs_confirmation"; message: string })
      : null,
  formatConnectionError: (e: unknown) =>
    e instanceof Error ? e.message : String(e),
  dbGridSchema: async (
    _id: string,
    _schema: string | null,
    table: string,
  ): Promise<{ table_name: string; primary_keys: string[] }> => {
    const pks = gridSchemas.get(table);
    if (pks === "error") throw new Error("describe failed");
    if (pks == null) throw new Error(`no fixture table ${table}`);
    return { table_name: table, primary_keys: pks };
  },
}));

// The connections/nav stores only feed `run()` its target — stub them so the
// test does not have to drive the whole connect flow. The row is module-level
// so the #2462 case can flip `connected` mid-test.
const TEST_ROW = {
  id: "c1",
  name: "test",
  driver: "postgres",
  mock: false,
  connected: true,
};
// #2540: the tunnel-death surfacing hook — the dead-tunnel case sets the
// error text, every other test keeps it null (the driver error shows).
const tunnelDeaths = { value: null as string | null };
vi.mock("./connections", () => ({
  useConnectionsStore: () => ({
    byId: new Map([["c1", TEST_ROW]]),
    surfaceTunnelDeath: async () => tunnelDeaths.value,
  }),
}));
vi.mock("./shellNav", () => ({
  useShellNavStore: () => ({ selectedConnectionId: "c1" }),
}));

/* #2081: the history wire — a module-level spy whose call bodies reference
   it (the gridSchemas TDZ pattern above). */
const historyCalls: [string, string][] = [];
vi.mock("../api/queryHistory", () => ({
  historyRecord: vi.fn(async (id: string, sql: string) => {
    historyCalls.push([id, sql]);
  }),
}));

import { flushPromises } from "@vue/test-utils";
import { dbCancelQuery } from "../api/query";
import { useQueryResultStore } from "./queryResult";
import { splitStatements } from "../ui/sqlStatementSplitter";
import { useConfirmStore } from "./confirm";
import { useGridStagingStore } from "./gridStaging";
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

/* #2087: the workspace result's staging target — extractTableTarget +
   sqlResultGridSaveEnabled parity; refreshLastRun powers the post-apply
   grid refresh. */
describe("staging target wiring (#2087)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    streams = [];
    gridSchemas.clear();
  });

  /** Run the single stream to completion — the wiring happens in run(). */
  async function runWith(sql: string, names: string[], rows: unknown[][] = []) {
    const query = useQueryResultStore();
    const p = query.run(sql);
    expect(streams).toHaveLength(1);
    streams[0]!.onEvent({ type: "columns", names });
    for (let i = 0; i < rows.length; i += 2) {
      streams[0]!.onEvent({ type: "rows", rows: rows.slice(i, i + 2), offset: i });
    }
    streams[0]!.onEvent(done(rows.length, 1));
    streams[0]!.resolve();
    await p;
    return query;
  }

  it("wires the target for a simple single-table SELECT", async () => {
    gridSchemas.set("users", ["id"]);
    await runWith(
      "SELECT id, name FROM users",
      ["id", "name"],
      [
        [1, "a"],
        [2, "b"],
      ],
    );
    expect(useGridStagingStore().target).toEqual({
      connectionId: "c1",
      tableName: "users",
      schema: null,
      objectId: null,
      primaryKeys: ["id"],
    });
  });

  it("forwards the extracted schema to the describe", async () => {
    gridSchemas.set("accounts", ["id"]);
    await runWith('SELECT id FROM "public"."accounts"', ["id"]);
    expect(useGridStagingStore().target).toMatchObject({
      tableName: "accounts",
      schema: "public",
      primaryKeys: ["id"],
    });
  });

  it("leaves the target null when a PK is missing from the result", async () => {
    gridSchemas.set("users", ["id"]);
    await runWith("SELECT name FROM users", ["name"]);
    expect(useGridStagingStore().target).toBeNull();
  });

  it("leaves the target null for a JOIN", async () => {
    gridSchemas.set("users", ["id"]);
    await runWith(
      "SELECT u.id FROM users u JOIN orders o ON u.id = o.uid",
      ["id"],
    );
    expect(useGridStagingStore().target).toBeNull();
  });

  it("leaves the target null when the describe fails", async () => {
    gridSchemas.set("users", "error");
    const query = await runWith("SELECT id FROM users", ["id"]);
    expect(useGridStagingStore().target).toBeNull();
    // A failed describe is non-blocking (#2403 pattern) — the run itself
    // still succeeded.
    expect(query.error).toBeNull();
  });

  it("refreshLastRun re-runs the last SQL; reset clears it", async () => {
    gridSchemas.set("users", ["id"]);
    const query = await runWith("SELECT id FROM users", ["id"]);
    query.refreshLastRun();
    await new Promise((r) => setTimeout(r, 0));
    expect(streams).toHaveLength(2);
    expect(streams[1]!.sql).toBe("SELECT id FROM users");

    // A table load (reset) forgets the workspace SQL — its own handler
    // reloads instead.
    query.reset();
    query.refreshLastRun();
    await new Promise((r) => setTimeout(r, 0));
    expect(streams).toHaveLength(2);
  });
});

describe("history recording (#2081)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    streams = [];
    historyCalls.length = 0;
  });

  it("a successful run records the SQL that ran for the connection", async () => {
    const query = useQueryResultStore();
    const p = query.run("SELECT 1");
    streams[0]!.onEvent({ type: "columns", names: ["A"] });
    streams[0]!.onEvent(done(1, 2));
    streams[0]!.resolve();
    await p;
    await flushPromises(); // the fire-and-forget record wire
    expect(historyCalls).toEqual([["c1", "SELECT 1"]]);
  });
});

describe("disconnected row gate (#2462)", () => {
  it("run() refuses a dead session instead of answering not_found", async () => {
    const query = useQueryResultStore();
    const status = useShellStatusStore();
    streams = []; // earlier describes' runs must not count here
    TEST_ROW.connected = false;

    await query.run("SELECT a");

    expect(query.error).toBe("Disconnected — reconnect to run");
    expect(status.statusMessage).toContain("Disconnected");
    expect(streams).toHaveLength(0);
    TEST_ROW.connected = true;
  });
});

/* #2540: a tunnel that died mid-session — the status bar carries the
   tunnel's relay/session error, not the opaque driver failure. */
describe("dead tunnel surfacing (#2540)", () => {
  it("run() surfaces the tunnel error over the driver failure", async () => {
    setActivePinia(createPinia());
    streams = [];
    tunnelDeaths.value = "session closed";

    const query = useQueryResultStore();
    const status = useShellStatusStore();
    const p = query.run("SELECT a");
    expect(streams).toHaveLength(1);
    streams[0].reject(new Error("channel closed"));
    await p;

    expect(query.error).toBe("session closed");
    expect(status.statusMessage).toBe("session closed");
    tunnelDeaths.value = null;
  });

  it("the mid-stream error event surfaces the tunnel death too (#2540)", async () => {
    setActivePinia(createPinia());
    streams = [];
    tunnelDeaths.value = "accept: io error";

    const query = useQueryResultStore();
    const status = useShellStatusStore();
    const p = query.run("SELECT a");
    expect(streams).toHaveLength(1);
    // The backend can deliver the failure as a stream event and resolve —
    // the success tail must surface the death like the reject path does.
    streams[0].onEvent({
      type: "error",
      error: { kind: "io", message: "channel closed" },
    } as QueryEvent);
    streams[0].resolve();
    await p;

    expect(query.error).toBe("accept: io error");
    expect(status.statusMessage).toBe("accept: io error");
    tunnelDeaths.value = null;
  });
});

/* #2077: script execute mode — the statements run one at a time, the run
   stops at the first error with the Flutter-parity «Statement k of n failed
   (line L)», and the grid keeps the first statement that returned columns. */
describe("script execution (#2077)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    streams = [];
    historyCalls.length = 0;
    gridSchemas.clear();
  });

  /** Let the run's promise chain reach the next statement (or settle). */
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("runs statements sequentially and stops at the first error", async () => {
    const query = useQueryResultStore();
    const status = useShellStatusStore();
    const p = query.runScript(
      [
        { sql: "SELECT 1", line: 1, offset: 0 },
        { sql: "SELECT 2", line: 3, offset: 17 },
        { sql: "SELECT 3", line: 5, offset: 27 },
      ],
      "SELECT 1;\n-- mid\nSELECT 2;\nSELECT 3;",
    );
    expect(streams.map((s) => s.sql)).toEqual(["SELECT 1"]);
    streams[0].onEvent({ type: "columns", names: ["A"] });
    streams[0].onEvent(done(1, 1));
    streams[0].resolve();
    await tick();
    expect(streams.map((s) => s.sql)).toEqual(["SELECT 1", "SELECT 2"]);
    streams[1].reject(new Error("boom"));
    const failedAt = await p;

    // The Flutter-parity failure surface, and statement three never ran.
    expect(query.error).toBe("Statement 2 of 3 failed (line 3): boom");
    // #2078: the run resolves with the failed statement's offset — the
    // host collapses the caret onto it.
    expect(failedAt).toBe(17);
    expect(status.statusMessage).toContain("Statement 2 of 3 failed");
    expect(streams).toHaveLength(2);
    expect(query.running).toBe(false);
  });

  it("shows the first statement's columns and reports the script summary", async () => {
    gridSchemas.set("users", ["id"]);
    const query = useQueryResultStore();
    const status = useShellStatusStore();
    const p = query.runScript(
      [
        { sql: "SELECT id FROM users", line: 1 },
        { sql: "UPDATE t SET x = 1", line: 4 },
      ],
      "SELECT id FROM users;\nUPDATE t SET x = 1;",
    );
    streams[0].onEvent({ type: "columns", names: ["id"] });
    streams[0].onEvent({ type: "rows", rows: [[7]], offset: 0 });
    streams[0].onEvent(done(1, 2));
    streams[0].resolve();
    await tick();
    // The second statement is a write — its done event carries the count.
    streams[1].onEvent({
      type: "done",
      row_count: 0,
      truncated: false,
      affected_rows: 1,
      elapsed_ms: 3,
    });
    streams[1].resolve();
    // #2078: a clean run resolves with no failed offset.
    expect(await p).toBeNull();

    // The first statement that returned columns keeps the grid (#2077 shown).
    expect(query.columns).toEqual(["id"]);
    expect(query.rows).toEqual([[7]]);
    expect(status.statusMessage).toMatch(/^2 statements · 1 rows affected · \d+ ms$/);
    // #2081: one history entry, with the whole script text.
    expect(historyCalls).toEqual([["c1", "SELECT id FROM users;\nUPDATE t SET x = 1;"]]);
  });

  /* Security review: a cancel landing on a catch-up statement (#2535 —
     the DML ran to completion) must end the script instead of leaking the
     flag into a later statement's genuine error. */
  it("a cancel mid-script ends the script, keeping the shown result", async () => {
    gridSchemas.set("t", ["id"]);
    const query = useQueryResultStore();
    const status = useShellStatusStore();
    const p = query.runScript(
      [
        { sql: "SELECT id FROM t", line: 1 },
        { sql: "SELECT 1", line: 2 },
      ],
      "SELECT id FROM t;\nSELECT 1;",
    );
    // The cancel arrives while statement one streams — its catch-up
    // completes (no driver error), then the loop must stop.
    streams[0].onEvent({ type: "columns", names: ["id"] });
    streams[0].onEvent({ type: "rows", rows: [[7]], offset: 0 });
    streams[0].onEvent(done(1, 1));
    streams[0].resolve();
    query.cancel();
    await tick();
    await p;

    expect(streams).toHaveLength(1);
    expect(query.error).toBe("Cancelled");
    expect(status.statusMessage).toBe("Cancelled");
    expect(query.running).toBe(false);
    // Security review: the completed statement's result survives the
    // cancel instead of the grid going empty.
    expect(query.columns).toEqual(["id"]);
    expect(query.rows).toEqual([[7]]);
    // Round 3: the kept result also keeps its staging wiring — Save
    // Changes targets the shown statement's table.
    await flushPromises();
    expect(useGridStagingStore().target).toMatchObject({
      connectionId: "c1",
      tableName: "t",
    });
  });

  /* Security review / Flutter `lastExecutedSql`: the staged-apply re-run
     replays the SHOWN statement, not the whole script. */
  it("refreshLastRun after a script re-runs the shown statement", async () => {
    gridSchemas.set("users", ["id"]);
    const query = useQueryResultStore();
    const p = query.runScript(
      [
        { sql: "SELECT id FROM users", line: 1 },
        { sql: "UPDATE t SET x = 1", line: 2 },
      ],
      "SELECT id FROM users;\nUPDATE t SET x = 1;",
    );
    streams[0].onEvent({ type: "columns", names: ["id"] });
    streams[0].onEvent({ type: "rows", rows: [[7]], offset: 0 });
    streams[0].onEvent(done(1, 2));
    streams[0].resolve();
    await tick();
    streams[1].onEvent(done(0, 3));
    streams[1].resolve();
    await p;

    query.refreshLastRun();
    await tick();
    expect(streams).toHaveLength(3);
    expect(streams[2].sql).toBe("SELECT id FROM users");
  });

  it("confirms a destructive statement mid-script and retries it", async () => {
    const query = useQueryResultStore();
    const dlg = useConfirmStore();
    const p = query.runScript(
      [
        { sql: "SELECT 1", line: 1 },
        { sql: "DROP TABLE t", line: 2 },
      ],
      "SELECT 1;\nDROP TABLE t;",
    );
    streams[0].onEvent(done(0, 1));
    streams[0].resolve();
    await tick();
    expect(streams).toHaveLength(2);
    streams[1].reject({
      kind: "needs_confirmation",
      message: 'DROP TABLE "t" requires confirmation.',
    });
    for (let i = 0; i < 20 && dlg.request == null; i++) await tick();
    expect(dlg.request?.title).toBe("Destructive statement");
    expect(dlg.request?.preview).toBe("DROP TABLE t");
    dlg.settle(true);
    for (let i = 0; i < 20 && streams.length < 3; i++) await tick();
    expect(streams[2].sql).toBe("DROP TABLE t");
    expect(streams[2].confirmed).toBe(true);
    streams[2].onEvent(done(0, 1));
    streams[2].resolve();
    await p;

    expect(query.error).toBeNull();
    expect(statusOf()).toMatch(/^2 statements/);
  });

  function statusOf() {
    return useShellStatusStore().statusMessage;
  }
});

/* #2590: the palette's Execute Query routes a multi-statement script
   through the script loop — the whole text never reaches a one-statement
   driver. The real `onExecuteQuery` handler is copied here: pg's raw
   «cannot insert multiple commands into a prepared statement» and rusqlite's
   silent tail-drop both happen at prepare, which the per-statement stream
   avoids. */
function executeQuery(
  text: string,
  query: ReturnType<typeof useQueryResultStore>,
) {
  const spans = splitStatements(text, /* backslashEscapes */ false);
  const statements = spans.map((s) => ({
    sql: text.slice(s.start, s.end),
    line: s.line,
  }));
  if (statements.length <= 1) {
    void query.run(statements[0]?.sql ?? text);
    return;
  }
  void query.runScript(statements, text);
}

describe("palette whole-scope routing (#2590)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    streams = [];
    historyCalls.length = 0;
    gridSchemas.clear();
  });

  /** Let the run's promise chain reach the next statement (or settle). */
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("multi-text goes to the script loop, not the one-shot prepare", async () => {
    const query = useQueryResultStore();
    const status = useShellStatusStore();
    // The pre-#2590 failure: the whole text reached pg as ONE prepare.
    const p = new Promise<void>((resolve) => {
      executeQuery("SELECT 1;\nSELECT 2;", query);
      (async () => {
        streams[0].onEvent({ type: "columns", names: ["A"] });
        streams[0].onEvent(done(1, 1));
        streams[0].resolve();
        await tick();
        streams[1].onEvent({ type: "columns", names: ["B"] });
        streams[1].onEvent(done(1, 2));
        streams[1].resolve();
        resolve();
      })();
    });
    // Each statement runs alone — the split keeps the drivers happy.
    await tick();
    expect(streams.map((s) => s.sql)).toEqual(["SELECT 1", "SELECT 2"]);
    await p;
    expect(status.statusMessage).toMatch(/^2 statements · \d+ ms$/);
    expect(query.error).toBeNull();
  });

  it("SQLite tail executes — the silent truncation is gone", async () => {
    const query = useQueryResultStore();
    executeQuery("INSERT INTO a VALUES (1); INSERT INTO a VALUES (2);", query);
    streams[0].onEvent(done(0, 1));
    streams[0].resolve();
    await tick();
    expect(streams.map((s) => s.sql)).toEqual([
      "INSERT INTO a VALUES (1)",
      "INSERT INTO a VALUES (2)",
    ]);
    streams[1].onEvent(done(0, 1));
    streams[1].resolve();
  });

  it("single text keeps the one-shot run path", async () => {
    const query = useQueryResultStore();
    executeQuery("SELECT 1;", query);
    expect(streams).toHaveLength(1);
    expect(streams[0].sql).toBe("SELECT 1");
  });
});

describe("query cancellation (#2036)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    streams = [];
    vi.mocked(dbCancelQuery).mockClear();
  });

  it("cancel() maps the driver's interruption error to Cancelled", async () => {
    const query = useQueryResultStore();
    const status = useShellStatusStore();

    const p = query.run("SELECT heavy()");
    expect(streams).toHaveLength(1);
    query.cancel();
    await flushPromises();
    expect(vi.mocked(dbCancelQuery)).toHaveBeenCalledWith("c1");

    // The driver surfaces the cancellation as its interruption error.
    streams[0].reject(new Error("canceling statement due to user request"));
    await p;

    expect(query.error).toBe("Cancelled");
    expect(status.statusMessage).toBe("Cancelled");
    expect(query.running).toBe(false);
  });

  /* #2535: a pg/mysql DML is a single execute — cancel has nothing to
     interrupt, so the status bar must announce the catch-up. */
  it.each(["postgres", "mysql"] as const)(
    "cancel on %s DML announces the catch-up (#2535)",
    async (driver) => {
      const prevDriver = TEST_ROW.driver;
      TEST_ROW.driver = driver;
      const query = useQueryResultStore();
      const status = useShellStatusStore();

      const p = query.run("UPDATE t SET x = 1");
      expect(streams).toHaveLength(1);
      query.cancel();
      expect(status.isBusy).toBe(true);
      expect(status.statusMessage).toBe(
        "Cancelling… DML will still run to completion",
      );

      streams[0].resolve();
      await p;
      TEST_ROW.driver = prevDriver;
    },
  );

  it("cancel on a streaming SELECT stays silent about the DML catch-up (#2535)", async () => {
    const query = useQueryResultStore();
    const status = useShellStatusStore();

    const p = query.run("SELECT heavy()");
    query.cancel();
    expect(status.statusMessage).toBe("Running…");

    streams[0].reject(new Error("cancelled"));
    await p;
    expect(status.statusMessage).toBe("Cancelled");
  });

  it("the cancel flag does not leak into the next run", async () => {
    const query = useQueryResultStore();

    const p1 = query.run("SELECT 1");
    query.cancel();
    streams[0].reject(new Error("cancelled"));
    await p1;
    expect(query.error).toBe("Cancelled");

    // reset() inside the new run clears the flag — a genuine failure
    // reports the driver's error again.
    const p2 = query.run("SELECT 2");
    streams[1].reject(new Error("boom"));
    await p2;
    expect(query.error).toBe("boom");
  });
});
