//! #2510: the history dialog's tab wiring at the SqlWorkspace seam — the
//! Replace action overwrites the active editor's buffer and the Open in New
//! Tab action seeds a fresh SQL tab (Flutter `addNewTab(initialSql:)`
//! parity, generic_sql_workspace.dart:877).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  historyList,
  type SqlHistoryEntry,
} from "../api/queryHistory";
import { useConnectionsStore, type LiveConnection } from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import { useWorkspaceStore } from "../stores/workspace";
import SqlEditor from "./SqlEditor.vue";
import SqlQueryHistoryDialog from "./SqlQueryHistoryDialog.vue";
import SqlWorkspace from "./SqlWorkspace.vue";
import { dbCancelQuery } from "../api/query";
import { useQueryResultStore } from "../stores/queryResult";

vi.mock("../api/queryHistory", () => ({
  historyList: vi.fn(),
  historyClear: vi.fn(),
  historySetPinned: vi.fn(),
  historyRecord: vi.fn(),
  SQL_HISTORY_LIMIT: 100,
}));

// #2036: the cancel control fires `dbCancelQuery` through the store.
vi.mock("../api/query", () => ({
  dbExecuteQuery: vi.fn(),
  dbCancelQuery: vi.fn(async () => true),
}));

// The DisconnectLiveState.test.ts precedent: the theme/motion readers need
// matchMedia, which jsdom ships (the guard never fires); the localStorage
// stub is belt-and-braces and ResizeObserver comes from vitest.setup.ts
// (#2792).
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

const ENTRY: SqlHistoryEntry = {
  id: 1,
  connection_id: "pg1",
  sql_text: "SELECT 1\n  FROM t",
  recorded_at: "2026-12-15T10:00:00.000000Z",
  pinned: false,
};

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

describe("SqlWorkspace history tab wiring (#2510)", () => {
  let wrapper: VueWrapper;

  beforeEach(async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    vi.mocked(historyList).mockResolvedValue([{ ...ENTRY }]);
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

  /** Ctrl/Cmd+H (SqlEditor's history emit) opens the dialog. */
  async function openHistory() {
    wrapper.findComponent(SqlEditor).vm.$emit("history");
    await flushPromises();
    return wrapper.findComponent(SqlQueryHistoryDialog);
  }

  it("Replace overwrites the active editor buffer", async () => {
    const ws = useWorkspaceStore();
    const dlg = await openHistory();
    await dlg.findAll("[data-testid='history-row']")[0]!.trigger("click");
    await flushPromises();
    await dlg.get("[data-testid='replace-accept']").trigger("click");
    await flushPromises();
    expect(ws.sqlFor(ws.activeId!)).toBe("SELECT 1\n  FROM t");
    expect(ws.tabs).toHaveLength(1); // no new tab
  });

  it("Open in New Tab seeds a fresh SQL tab and activates it", async () => {
    const ws = useWorkspaceStore();
    const dlg = await openHistory();
    await dlg.get("[data-testid='history-newtab']").trigger("click");
    await flushPromises();
    expect(ws.tabs).toHaveLength(2);
    const active = ws.activeTab!;
    expect(active.kind).toBe("sql");
    expect(ws.sqlFor(active.id)).toBe("SELECT 1\n  FROM t");
    expect(ws.isDirty(active.id)).toBe(false); // seeded = saved, clean
  });
});
describe("SqlWorkspace cancel control (#2036)", () => {
  let wrapper: VueWrapper;

  async function mountRunning(running: boolean) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionsStore();
    store.items.push({ ...PG });
    store.byId.set("pg1", store.items[0]!);
    useShellNavStore().selectConnection("pg1");
    useQueryResultStore().running = running;
    wrapper = mount(SqlWorkspace, {
      global: { plugins: [pinia] },
      attachTo: document.body,
    });
    await flushPromises();
  }

  beforeEach(() => {
    vi.mocked(dbCancelQuery).mockClear();
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  it("surfaces the Cancel control while a query streams and fires the store cancel", async () => {
    await mountRunning(true);
    const cancel = wrapper.get('[data-testid="sql-cancel"]');
    await cancel.trigger("click");
    expect(vi.mocked(dbCancelQuery)).toHaveBeenCalledWith("pg1");
  });

  it("stays hidden while idle", async () => {
    await mountRunning(false);
    expect(wrapper.find('[data-testid="sql-cancel"]').exists()).toBe(false);
  });
});
