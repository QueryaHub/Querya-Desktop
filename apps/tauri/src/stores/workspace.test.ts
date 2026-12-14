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
    dlg.settle(true);
    await settle();
    expect(ws.tabs.some((t) => t.id === tab.id)).toBe(false);
    expect(tab.id in ws.sqlBuffers).toBe(false);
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