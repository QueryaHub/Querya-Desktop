import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";

// #2104: the dirty-guard confirm routes through the shared confirm store
// (the dialog replaces window.confirm) — the test settles its request.
import { useConfirmStore } from "./confirm";
import { useWorkspaceStore } from "./workspace";

/** One timer tick — lets requestClose's `.then` continuation land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("workspace dirty registry (#2076)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("fresh sql tabs start clean and go dirty on edit", () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab();
    expect(ws.isDirty(tab.id)).toBe(false);

    ws.setSql(tab.id, `${ws.sqlFor(tab.id)}-- edited`);
    expect(ws.isDirty(tab.id)).toBe(true);

    ws.markSaved(tab.id);
    expect(ws.isDirty(tab.id)).toBe(false);
  });

  it("requestClose guards a dirty tab and drops its buffers when accepted", async () => {
    const ws = useWorkspaceStore();
    const dlg = useConfirmStore();
    const tab = ws.addTab();
    ws.setSql(tab.id, "SELECT 1;");

    // Declined confirm → the dialog opened, the tab stays.
    ws.requestClose(tab.id);
    expect(dlg.request).not.toBeNull();
    dlg.settle(false);
    await settle();
    expect(ws.tabs.some((t) => t.id === tab.id)).toBe(true);

    // Accepted → gone, buffer + snapshot dropped.
    ws.requestClose(tab.id);
    expect(dlg.request?.confirmLabel).toBe("Discard & close");
    // #2467: the close guard must not inherit the destructive-run hold.
    expect(dlg.request?.holdSeconds).toBe(0);
    dlg.settle(true);
    await settle();
    expect(ws.tabs.some((t) => t.id === tab.id)).toBe(false);
    expect(tab.id in ws.sqlBuffers).toBe(false);
  });

  /// #2471: the Welcome tab's editor binds the same buffer — its "●"
  /// must promise the same close guard the sql tabs have.
  it("a dirty welcome tab goes through the guard (#2471)", async () => {
    const ws = useWorkspaceStore();
    const dlg = useConfirmStore();
    const welcomeId = ws.activeId;
    expect(welcomeId).toBe("tab-1");

    // Typing creates the buffer without a savedSql snapshot → dirty.
    ws.setSql(welcomeId, `${ws.sqlFor(welcomeId)}-- typed`);
    expect(ws.isDirty(welcomeId)).toBe(true);

    ws.requestClose(welcomeId);
    expect(dlg.request).not.toBeNull();
    dlg.settle(true);
    await settle();
    // The guard closed it — the last-tab replacement welcome took over.
    expect(ws.tabs.some((t) => t.id === welcomeId)).toBe(false);
    expect(ws.tabs).toHaveLength(1);
    expect(ws.tabs[0]!.kind).toBe("welcome");
  });

  /// #2471 review: a snapshot-less buffer is measured against the
  /// fallback text the editor shows it — an echo of the untouched
  /// DEFAULT_SQL (SqlEditor's run() emit) must not read as dirty.
  it("an echo of the default text is not dirty (#2471 review)", () => {
    const ws = useWorkspaceStore();
    const welcomeId = ws.activeId;
    const shown = ws.sqlFor(welcomeId);
    ws.setSql(welcomeId, shown);
    expect(ws.isDirty(welcomeId)).toBe(false);
    ws.setSql(welcomeId, `${shown}-- x`);
    expect(ws.isDirty(welcomeId)).toBe(true);
    // Reverting to the shown text is clean again.
    ws.setSql(welcomeId, shown);
    expect(ws.isDirty(welcomeId)).toBe(false);
  });

  it("an untouched welcome tab still closes without asking (#2471)", () => {
    const ws = useWorkspaceStore();
    const dlg = useConfirmStore();
    const welcomeId = ws.activeId;
    ws.requestClose(welcomeId); // no buffer → not dirty → no dialog
    expect(dlg.request).toBeNull();
    expect(ws.tabs.some((t) => t.id === welcomeId)).toBe(false);
  });

  it("clean tabs close without asking", () => {
    const ws = useWorkspaceStore();
    const dlg = useConfirmStore();
    const welcomeId = ws.activeId;
    const tab = ws.addTab();
    ws.requestClose(tab.id);
    expect(dlg.request).toBeNull();
    expect(ws.tabs.some((t) => t.id === tab.id)).toBe(false);
    expect(ws.activeId).toBe(welcomeId); // last-but-one close falls back
  });

  it("closeTab clears the snapshot so a re-added tab starts clean", () => {
    const ws = useWorkspaceStore();
    const first = ws.addTab();
    ws.setSql(first.id, "SELECT 9;");
    ws.closeTab(first.id);
    const second = ws.addTab();
    expect(second.id).not.toBe(first.id);
    expect(ws.isDirty(second.id)).toBe(false);
  });
});

describe("workspace.formatActiveSql (#2080)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("uppercases keywords in the active sql tab — unknown dialect keeps the escapes", async () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab();
    ws.setSql(tab.id, "select a from t where b = 'it\\'s or not'");
    await ws.formatActiveSql(null);
    expect(ws.sqlFor(tab.id)).toBe("SELECT a FROM t WHERE b = 'it\\'s or not'");
  });

  it("a postgres connection turns the backslash escapes off", async () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab();
    ws.setSql(tab.id, "select 'C:\\', 'not null' from t");
    await ws.formatActiveSql({
      id: "c1",
      name: "pg",
      driver: "postgres",
      host: "h",
      port: 5432,
      database: "d",
      user: "u",
    });
    expect(ws.sqlFor(tab.id)).toBe("SELECT 'C:\\', 'not null' FROM t");
  });

  it("is idempotent on the fixture script", async () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab();
    ws.setSql(
      tab.id,
      readFileSync(`${process.cwd()}/fixtures/format/script.sql`, "utf8"),
    );
    await ws.formatActiveSql(null);
    const once = ws.sqlFor(tab.id);
    await ws.formatActiveSql(null);
    expect(ws.sqlFor(tab.id)).toBe(once);
  });

  it("ignores non-sql tabs", async () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab({ kind: "welcome" });
    await ws.formatActiveSql(null);
    expect(tab.id in ws.sqlBuffers).toBe(false);
  });
});
describe("workspace.addTab initialSql (#2510)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("seeds the new tab's buffer and starts it clean", () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab({ initialSql: "SELECT 1\n  FROM t" });
    expect(ws.activeId).toBe(tab.id); // the new tab activates
    expect(tab.kind).toBe("sql");
    expect(ws.sqlFor(tab.id)).toBe("SELECT 1\n  FROM t");
    expect(ws.isDirty(tab.id)).toBe(false); // seeded text counts as saved
  });
});

describe("workspace tab titles (#2585)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("unnamed tabs get unique Untitled-N labels", () => {
    const ws = useWorkspaceStore();
    const a = ws.addTab();
    const b = ws.addTab();
    expect(a.title).toMatch(/^Untitled-\d+$/);
    expect(b.title).toMatch(/^Untitled-\d+$/);
    expect(a.title).not.toBe(b.title);
  });

  it("a blank title falls back to the default label", () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab({ title: "  " });
    expect(tab.title).toMatch(/^Untitled-\d+$/);
  });
});
