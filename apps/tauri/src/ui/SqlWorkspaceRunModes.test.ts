//! #2077: the execute-mode seam at the SqlWorkspace level — the editor's
//! `run` emit carries the mode (statement-at-cursor vs whole script) and the
//! workspace turns the editor scope into per-statement SQL for the store.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbExecuteQuery } from "../api/query";
import { useConnectionsStore, type LiveConnection } from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import { useWorkspaceStore } from "../stores/workspace";
import SqlEditor from "./SqlEditor.vue";
import SqlWorkspace from "./SqlWorkspace.vue";

vi.mock("../api/query", () => ({
  dbExecuteQuery: vi.fn(async () => {}),
  dbCancelQuery: vi.fn(async () => true),
}));
vi.mock("../api/queryHistory", () => ({
  historyList: vi.fn(),
  historyClear: vi.fn(),
  historySetPinned: vi.fn(),
  historyRecord: vi.fn(async () => {}),
  SQL_HISTORY_LIMIT: 100,
}));

// The SqlWorkspaceHistory.test.ts precedent: matchMedia ships with jsdom
// (the guard never fires), the localStorage stub is belt-and-braces and
// ResizeObserver comes from vitest.setup.ts (#2792).
const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});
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
// ResizeObserver: vitest.setup.ts installs the functional one before the
// file body, so the old per-file never-firing stub here was dead code. (#2775)
/* jsdom has no layout: the #2078 reveal's codemirror measure calls
   `Range.getClientRects()` on a stray rAF after the test — without the
   polyfill (the useFocusTrap.test.ts precedent) that rejection is an
   unhandled error that fails the file's run. `[]` lands on codemirror's
   7px fallback, which the assertions never read. */
if (typeof Range.prototype.getClientRects !== "function") {
  Range.prototype.getClientRects = function getClientRects() {
    return [];
  } as unknown as typeof Range.prototype.getClientRects;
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

describe("SqlWorkspace execute modes (#2077)", () => {
  let wrapper: VueWrapper;

  beforeEach(async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    vi.mocked(dbExecuteQuery).mockClear();
    const store = useConnectionsStore();
    store.items.push({ ...PG });
    store.byId.set("pg1", store.items[0]!);
    useShellNavStore().selectConnection("pg1");
    wrapper = mount(SqlWorkspace, {
      global: { plugins: [pinia] },
      attachTo: document.body,
    });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.restoreAllMocks();
  });

  /** The buffer the editor (and the splitter) sees. */
  async function setBuffer(text: string) {
    const ws = useWorkspaceStore();
    ws.setSql(ws.activeId!, text);
    await flushPromises();
  }

  const executedSql = () =>
    vi.mocked(dbExecuteQuery).mock.calls.map((c) => c[1]);

  it("statement mode runs the statement under the caret only", async () => {
    await setBuffer("SELECT 1;\nSELECT 2;");
    // A fresh CM view's caret sits at offset 0 → the first statement.
    wrapper.findComponent(SqlEditor).vm.$emit("run", "statement");
    await flushPromises();
    expect(executedSql()).toEqual(["SELECT 1"]);
  });

  it("script mode runs every statement sequentially", async () => {
    await setBuffer("SELECT 1;\n-- mid\nSELECT 2;");
    wrapper.findComponent(SqlEditor).vm.$emit("run", "script");
    await flushPromises();
    // The leading comment travels with the statement it precedes — the
    // splitter's contract (the backend trims it before the driver).
    expect(executedSql()).toEqual(["SELECT 1", "-- mid\nSELECT 2"]);
  });

  /* #2078: the Flutter workspace collapses the caret onto the failed
     statement when the script stops at an error. */
  it("a failed script reveals the failed statement in the editor", async () => {
    await setBuffer("SELECT 1;\nSELECT 2;");
    vi.mocked(dbExecuteQuery)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("boom"));
    wrapper.findComponent(SqlEditor).vm.$emit("run", "script");
    await flushPromises();
    await flushPromises();
    const scope = wrapper.findComponent(SqlEditor).vm.getRunScope();
    expect(scope.from).toBe(10); // the second statement's span start
    expect(scope.to).toBe(10); // collapsed — a cursor, not a selection
  });

  it("an empty editor runs nothing", async () => {
    await setBuffer("");
    wrapper.findComponent(SqlEditor).vm.$emit("run", "script");
    await flushPromises();
    expect(executedSql()).toEqual([]);
  });
});