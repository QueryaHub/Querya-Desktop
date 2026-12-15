//! #2470: the result surface (queryResult + gridStaging + shellStatus) is a
//! singleton — a tab switch must hand it to the new tab instead of bleeding
//! the previous tab's grid, staged edits and status into it.
import { createPinia, getActivePinia, setActivePinia } from "pinia";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import type { QueryEvent } from "../api/query";
import { provideQueryaMotion } from "../motion";
import {
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useGridStagingStore } from "../stores/gridStaging";
import { useQueryResultStore } from "../stores/queryResult";
import { useShellNavStore } from "../stores/shellNav";
import { useShellStatusStore } from "../stores/shellStatus";
import { useWorkspaceStore } from "../stores/workspace";
import SqlWorkspace from "./SqlWorkspace.vue";

vi.mock("../api/queryHistory", () => ({
  historyList: vi.fn(),
  historyClear: vi.fn(),
  historySetPinned: vi.fn(),
  historyRecord: vi.fn(() => Promise.resolve()),
  SQL_HISTORY_LIMIT: 100,
}));

/// One-shot stream: the run emits a small grid and finishes.
vi.mock("../api/query", () => ({
  dbExecuteQuery: vi.fn(
    (
      _id: string,
      _sql: string,
      onEvent: (ev: QueryEvent) => void,
    ) => {
      onEvent({ type: "columns", names: ["name"] });
      onEvent({ type: "rows", rows: [["t1"], ["t2"]], offset: 0 });
      onEvent({
        type: "done",
        row_count: 2,
        truncated: false,
        elapsed_ms: 5,
      });
      return Promise.resolve();
    },
  ),
}));

vi.mock("../api/connection", async (importOriginal) => {
  const actual =
    (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    dbGridSchema: async (_id: string, _s: string | null, table: string) => ({
      table_name: table,
      primary_keys: ["name"],
    }),
  };
});

// The SqlWorkspaceHistory.test.ts precedent: the node test env has no
// localStorage and no matchMedia/ResizeObserver.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};
if (typeof window.matchMedia !== "function") {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
if (typeof globalThis.ResizeObserver !== "function") {
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const PG: LiveConnection = {
  id: "pg1",
  driver: "postgres",
  name: "prod",
  host: "db.example.com",
  port: 5432,
  database: "app",
  user: "u",
  connected: true,
};

/// The grid renders through QueryaMotion (the App.vue provider) — the
/// PreferencesDialog.test.ts TestHost precedent.
const TestHost = defineComponent({
  setup() {
    provideQueryaMotion();
    return () => h(SqlWorkspace);
  },
});

describe("SqlWorkspace per-tab result handoff (#2470)", () => {
  let wrapper: VueWrapper;

  beforeEach(async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionsStore();
    store.items.push({ ...PG });
    store.byId.set("pg1", store.items[0]!);
    useShellNavStore().selectConnection("pg1");
    wrapper = mount(TestHost, {
      global: { plugins: [pinia] },
      attachTo: document.body,
    });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.restoreAllMocks();
  });

  it("a tab switch clears the previous tab's grid, staging and status", async () => {
    const query = useQueryResultStore();
    const staging = useGridStagingStore();
    const status = useShellStatusStore();
    const ws = useWorkspaceStore();

    // Run the query on tab 1 — the grid lands in the singleton store.
    await wrapper.get("[data-testid='sql-run']").trigger("click");
    await flushPromises();
    expect(query.columns).toEqual(["name"]);
    expect(query.rowCount).toBe(2);
    expect(status.status.phase).toBe("done");

    // A fresh tab becomes active — the new tab must NOT inherit tab 1's
    // result surface.
    const tab2 = ws.addTab();
    await flushPromises();
    expect(ws.activeId).toBe(tab2.id);
    expect(query.columns).toEqual([]);
    expect(query.rows).toEqual([]);
    expect(query.rowCount).toBe(0);
    expect(staging.changeCount).toBe(0);
    expect(staging.target).toBe(null);
    expect(status.status.phase).toBe("idle");
    // The Run button of the new tab is live again (no bleed of `running`).
    expect(
      wrapper.get("[data-testid='sql-run']").attributes("disabled"),
    ).toBeUndefined();
  });

  it("switching back keeps the handoff symmetric — the cleared tab re-runs cleanly", async () => {
    const query = useQueryResultStore();
    const ws = useWorkspaceStore();
    await wrapper.get("[data-testid='sql-run']").trigger("click");
    await flushPromises();
    const tab2 = ws.addTab();
    await flushPromises();
    ws.activate(ws.tabs[0]!.id);
    await flushPromises();
    // Tab 1's stale grid did not survive the handoff; a fresh run on it
    // still works (no stuck generation/running state).
    expect(query.columns).toEqual([]);
    await wrapper.get("[data-testid='sql-run']").trigger("click");
    await flushPromises();
    expect(query.columns).toEqual(["name"]);
    expect(query.rowCount).toBe(2);
    expect(tab2.id).not.toBe(ws.tabs[0]!.id);
  });

  /// #2470 review: a tab change that happened WHILE the workspace was
  /// unmounted (the palette's tab commands run from any home tab) must
  /// still hand the singleton over on remount.
  it("a tab changed while unmounted hands off on remount", async () => {
    const query = useQueryResultStore();
    const ws = useWorkspaceStore();
    await wrapper.get("[data-testid='sql-run']").trigger("click");
    await flushPromises();
    expect(query.columns).toEqual(["name"]);

    // The tab changes WHILE the workspace is unmounted — the watch cannot
    // see it; the remount must.
    wrapper.unmount();
    const tab2 = ws.addTab();
    await flushPromises();
    expect(query.columns).toEqual(["name"]); // still the old tab's grid
    wrapper = mount(TestHost, {
      global: { plugins: [getActivePinia()!] },
      attachTo: document.body,
    });
    await flushPromises();
    expect(ws.activeId).toBe(tab2.id);
    expect(query.columns).toEqual([]);
    expect(query.rowCount).toBe(0);
  });
});