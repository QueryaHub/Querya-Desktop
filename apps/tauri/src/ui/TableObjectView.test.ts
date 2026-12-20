//! #2403: the driver connection's detail panel — a describe error (the
//! driver has no db.getTableSchema; the err-is-answer RECOMMENDED-method
//! contract) is non-blocking, the data preview still loads, and the
//! recommended-methods fallback (capabilities/stats/metadata) renders
//! per driver capability instead of the bare driver error.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbDescribeObject, dbObjectDdl } from "../api/connection";
import { dbExecuteQuery } from "../api/query";
import {
  extDriverCapabilities,
  extDriverObjectMetadata,
  extDriverServerStats,
  extRegistryScan,
} from "../api/extensions";
import { useShellNavStore } from "../stores/shellNav";
import { useConnectionsStore } from "../stores/connections";
import { useGridStagingStore } from "../stores/gridStaging";
import { useQueryResultStore } from "../stores/queryResult";
import TableObjectView from "./TableObjectView.vue";

vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  dbDescribeObject: vi.fn(),
  dbListColumns: vi.fn(),
  dbObjectDdl: vi.fn(),
}));

vi.mock("../api/query", () => ({ dbExecuteQuery: vi.fn() }));

vi.mock("../api/extensions", () => ({
  extDriverCapabilities: vi.fn(),
  extDriverServerStats: vi.fn(),
  extDriverObjectMetadata: vi.fn(),
  extRegistryScan: vi.fn(),
}));

// The relations tab's vue-flow stack stays out of the queue test.
vi.mock("./erd/ErdView.vue", () => ({
  default: { name: "ErdView", render: () => null },
}));

const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});

/** The clickhouse tree's table object — the connection is NOT in the
 * connections store (extension drivers are not materialized yet), the
 * view keys off the selection alone (#2403 scope). */
const CH_OBJECT = {
  connectionId: "ch1",
  name: "events",
  kind: "table" as const,
  objectId: "default.events",
};

async function mountView() {
  const pinia = createPinia();
  setActivePinia(pinia);
  useShellNavStore().selectObject({ ...CH_OBJECT });
  const wrapper = mount(TableObjectView, {
    global: {
      plugins: [pinia],
      // The grid pane owns glide/motion internals of its own — the
      // #2403 contract is the notice, the fallback cards and the
      // grid-host the data preview lights up.
      stubs: { ResultViewPane: true },
    },
  });
  await flushPromises();
  await flushPromises(); // the fallback load runs after setDone (#2033 tail)
  return wrapper;
}

describe("TableObjectView — driver detail fallback (#2403)", () => {
  beforeEach(() => {
    mem.clear();
    vi.clearAllMocks();
    vi.mocked(dbExecuteQuery).mockImplementation(
      async (_id, _sql, onEvent) => {
        onEvent({ type: "columns", names: ["EventDate", "Name"] });
        onEvent({
          type: "rows",
          rows: [
            ["2026-01-01", "a"],
            ["2026-01-02", "b"],
          ],
          offset: 0,
        });
        onEvent({ type: "done", row_count: 2, truncated: false, elapsed_ms: 3 });
      },
    );
  });

  it("a describe error does not abort the data preview — PK=[] and the notice render", async () => {
    vi.mocked(dbDescribeObject).mockRejectedValue({
      kind: "driver",
      driver: "clickhouse",
      message: "the driver does not serve db.getTableSchema",
    });
    vi.mocked(extDriverCapabilities).mockRejectedValue(
      "the driver does not serve db.getCapabilities",
    );
    vi.mocked(extDriverServerStats).mockResolvedValue({
      serverVersion: "24.8.1",
    });
    vi.mocked(extDriverObjectMetadata).mockResolvedValue({
      engine: "MergeTree",
      total_rows: "42",
      comment: "x".repeat(300), // over the 256-char render bound
      ["k".repeat(300)]: "v", // an oversized KEY bounds too (security r3)
    });

    const wrapper = await mountView();

    // The data preview loaded despite the describe error.
    expect(dbExecuteQuery).toHaveBeenCalledOnce();
    expect(wrapper.find(".grid-host").exists()).toBe(true);
    expect(wrapper.get(".meta").text()).toContain("2 rows");
    // The schema error is a non-blocking notice (Flutter schemaError
    // parity), not a status-bar failure.
    const note = wrapper.get('[data-testid="schema-error"]');
    expect(note.text()).toContain("db.getTableSchema");
    // PK degraded to [] — the staging target carries no primary keys.
    expect(useGridStagingStore().target?.primaryKeys).toEqual([]);
    // The fallback rendered the methods that answered, and a rejected
    // method renders no section («по возможностям драйвера»).
    const fb = wrapper.get('[data-testid="driver-fallback"]');
    expect(fb.text()).toContain("Server stats");
    expect(fb.text()).toContain("24.8.1");
    expect(fb.text()).toContain("MergeTree");
    expect(fb.text()).not.toContain("Capabilities");
    // The render is bounded: the oversized value truncates (security
    // review — the driver's payload must not size the DOM).
    const dds = fb.findAll("dd");
    expect(Math.max(...dds.map((d) => d.text().length))).toBeLessThanOrEqual(
      257,
    );
    expect(dds.some((d) => d.text().endsWith("…"))).toBe(true);
    const dts = fb.findAll("dt");
    expect(Math.max(...dts.map((d) => d.text().length))).toBeLessThanOrEqual(
      257,
    );
    expect(dts.some((d) => d.text().endsWith("…"))).toBe(true);
    expect(extDriverObjectMetadata).toHaveBeenCalledWith(
      "ch1",
      "default.events",
      "table",
    );
  });

  it("a failing data query still renders the fallback, and a non-object payload renders no section", async () => {
    vi.mocked(dbDescribeObject).mockRejectedValue({
      kind: "driver",
      driver: "clickhouse",
      message: "the driver does not serve db.getTableSchema",
    });
    // The data query fails AFTER the schema degradation is known — the
    // fallback must render anyway (the trigger rides schemaError, not
    // the query's success), and an array answer normalizes to no
    // section (the wire shape is driver-defined `Value`).
    vi.mocked(dbExecuteQuery).mockRejectedValue({
      kind: "io",
      message: "the pool went away",
    });
    vi.mocked(extDriverCapabilities).mockResolvedValue([
      { name: "mutations" },
    ] as unknown as Record<string, unknown>);
    vi.mocked(extDriverServerStats).mockResolvedValue({
      serverVersion: "24.8.1",
    });
    vi.mocked(extDriverObjectMetadata).mockResolvedValue({
      engine: "MergeTree",
    });

    const wrapper = await mountView();

    expect(wrapper.find('[data-testid="schema-error"]').exists()).toBe(true);
    const fb = wrapper.get('[data-testid="driver-fallback"]');
    expect(fb.text()).toContain("Object metadata");
    expect(fb.text()).toContain("MergeTree");
    expect(fb.text()).toContain("Server stats");
    expect(fb.text()).not.toContain("Capabilities");

    // #2711 F4 (security review): a FAILED load retries on the
    // round-trip — the error is not a dead end without re-selecting the
    // object (a successful load's rows stay; the failed one re-runs).
    const nav = useShellNavStore();
    nav.objectTab = "relations";
    await flushPromises();
    nav.objectTab = "data";
    await flushPromises();
    expect(dbExecuteQuery).toHaveBeenCalledTimes(2);
  });

  it("a re-triggered load still renders the card — the queue re-runs for the newer generation", async () => {
    // The resource bound (security review r4): the fallback batches run
    // SERIALIZED, and a re-trigger while one is in flight must not
    // leave the card-less view — the queued batch re-runs for the
    // newer generation once the stale one drains.
    vi.mocked(dbDescribeObject).mockRejectedValue({
      kind: "driver",
      driver: "clickhouse",
      message: "the driver does not serve db.getTableSchema",
    });
    // Assigned by the first extDriverServerStats call (batch 1); each
    // call re-arms it, so the test resolves one batch at a time.
    let statsGate!: (v: Record<string, unknown>) => void;
    vi.mocked(extDriverServerStats).mockImplementation(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          statsGate = resolve;
        }),
    );
    vi.mocked(extDriverCapabilities).mockResolvedValue({
      supportsMutations: true,
    });
    vi.mocked(extDriverObjectMetadata).mockResolvedValue({
      engine: "MergeTree",
    });

    const wrapper = await mountView();
    // Batch 1 is in flight with its stats call pending.
    await flushPromises();
    expect(extDriverServerStats).toHaveBeenCalledOnce();

    // #2711 F4: the data↔relations round-trip no longer re-runs the load
    // pipeline — the query store outlives the v-if pane's remount, so a
    // return to "data" paints the rows already in the store.
    const nav = useShellNavStore();
    nav.objectTab = "relations";
    await flushPromises();
    nav.objectTab = "data";
    await flushPromises();
    expect(extDriverServerStats).toHaveBeenCalledOnce(); // no reload on return

    // The appliedCount bump (#2539) re-triggers the load (gen 2) — the
    // queued batch waits for batch 1 to drain.
    useGridStagingStore().appliedCount += 1;
    await flushPromises();
    expect(extDriverServerStats).toHaveBeenCalledOnce(); // serialized — no second batch yet

    statsGate({ serverVersion: "24.8.1" }); // batch 1 drains (stale → dropped)
    await flushPromises();
    expect(extDriverServerStats).toHaveBeenCalledTimes(2); // the queued batch runs
    statsGate({ serverVersion: "24.8.1" }); // batch 2 drains
    await flushPromises();

    const fb = wrapper.get('[data-testid="driver-fallback"]');
    expect(fb.text()).toContain("Server stats");
    expect(fb.text()).toContain("MergeTree");
  });

  it("a served schema keeps the happy path — no notice, no fallback calls", async () => {
    vi.mocked(dbDescribeObject).mockResolvedValue({
      table_name: "events",
      schema: "default",
      columns: [],
      primary_keys: ["EventDate"],
    });

    const wrapper = await mountView();

    expect(dbExecuteQuery).toHaveBeenCalledOnce();
    expect(wrapper.find('[data-testid="schema-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="driver-fallback"]').exists()).toBe(
      false,
    );
    expect(extDriverCapabilities).not.toHaveBeenCalled();
    expect(extDriverServerStats).not.toHaveBeenCalled();
    expect(extDriverObjectMetadata).not.toHaveBeenCalled();
    expect(useGridStagingStore().target?.primaryKeys).toEqual(["EventDate"]);
  });
});
describe("TableObjectView — LIMIT truncation indicator (#2040)", () => {
  /** Stream `count` rows so the component can decide on the cap. */
  function streamRows(count: number) {
    vi.mocked(dbExecuteQuery).mockImplementation(async (_id, _sql, onEvent) => {
      onEvent({ type: "columns", names: ["Name"] });
      onEvent({
        type: "rows",
        rows: Array.from({ length: count }, (_, i) => [`r${i}`]),
        offset: 0,
      });
      onEvent({ type: "done", row_count: count, truncated: false, elapsed_ms: 3 });
    });
  }

  beforeEach(() => {
    mem.clear();
    vi.clearAllMocks();
  });

  it("a capped result badges the meta and trims the +1 probe row", async () => {
    streamRows(201);

    const wrapper = await mountView();

    // The fetch asked for limit + 1 — the probe row must not render.
    const sql = vi.mocked(dbExecuteQuery).mock.calls[0][1];
    expect(sql).toContain("LIMIT 201");
    expect(wrapper.get('[data-testid="limit-badge"]').text()).toContain(
      "LIMIT 200",
    );
    expect(wrapper.get(".meta").text()).toContain("200 rows");
    expect(useQueryResultStore().rows).toHaveLength(200);
    expect(useQueryResultStore().rowCount).toBe(200);
  });

  it("an uncapped result shows no badge", async () => {
    streamRows(200);

    const wrapper = await mountView();

    expect(wrapper.find('[data-testid="limit-badge"]').exists()).toBe(false);
    expect(wrapper.get(".meta").text()).toContain("200 rows");
    expect(useQueryResultStore().rowCount).toBe(200);
  });
});

describe("TableObjectView — extension DDL surface (#2807)", () => {
  beforeEach(() => {
    mem.clear();
    vi.clearAllMocks();
    vi.mocked(dbExecuteQuery).mockImplementation(async (_id, _sql, onEvent) => {
      onEvent({ type: "columns", names: ["Name"] });
      onEvent({ type: "rows", rows: [["a"]], offset: 0 });
      onEvent({ type: "done", row_count: 1, truncated: false, elapsed_ms: 1 });
    });
    // The extension branch's catalog scan (#2485) — an empty scan
    // degrades the family axis to the driver id, like a failed scan.
    vi.mocked(extRegistryScan).mockResolvedValue({
      installed: [],
      skipped: [],
      warnings: [],
    });
  });

  it("an extension connection shows the DDL button and rides db.getObjectDDL", async () => {
    vi.mocked(dbObjectDdl).mockResolvedValue(
      "CREATE TABLE default.events (id UInt64) ENGINE = MergeTree ORDER BY id",
    );
    const wrapper = await mountView();
    // mountView owns the pinia — the connection lands in ITS store.
    useConnectionsStore().byId.set("ch1", {
      id: "ch1",
      name: "ClickHouse",
      driver: "clickhouse",
      extensionId: "queryahub.clickhouse-driver",
      host: "127.0.0.1",
      port: 8123,
      database: "default",
      user: "querya",
    });
    await flushPromises();
    await wrapper.get('[data-testid="object-ddl-button"]').trigger("click");
    await flushPromises();
    expect(dbObjectDdl).toHaveBeenCalledWith("ch1", "default.events");
  });

  it("a non-SQL built-in connection shows no DDL button", async () => {
    const wrapper = await mountView();
    useConnectionsStore().byId.set("ch1", {
      id: "ch1",
      name: "Cache",
      driver: "redis",
      host: "127.0.0.1",
      port: 6379,
      database: "0",
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="object-ddl-button"]').exists()).toBe(
      false,
    );
  });
});
