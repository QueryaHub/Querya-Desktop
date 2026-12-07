import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The dirty-guard confirm path needs window.confirm; the node test env has
// no window (same shim pattern as connections.test.ts).
const confirm = vi.fn(() => false);
(globalThis as Record<string, unknown>).window = { confirm };

import { useWorkspaceStore } from "./workspace";

describe("workspace dirty registry (#2076)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    confirm.mockClear();
    confirm.mockReturnValue(false);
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

  it("requestClose guards a dirty tab and drops its buffers when accepted", () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab();
    ws.setSql(tab.id, "SELECT 1;");

    // Declined confirm → the tab stays.
    ws.requestClose(tab.id);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ws.tabs.some((t) => t.id === tab.id)).toBe(true);

    // Accepted → gone, buffer + snapshot dropped.
    confirm.mockReturnValue(true);
    ws.requestClose(tab.id);
    expect(ws.tabs.some((t) => t.id === tab.id)).toBe(false);
    expect(tab.id in ws.sqlBuffers).toBe(false);
  });

  it("clean tabs close without asking", () => {
    const ws = useWorkspaceStore();
    const welcomeId = ws.activeId;
    const tab = ws.addTab();
    ws.requestClose(tab.id);
    expect(confirm).not.toHaveBeenCalled();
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