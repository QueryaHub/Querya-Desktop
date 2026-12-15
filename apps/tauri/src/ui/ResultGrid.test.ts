//! #2541: the grid's window-level Ctrl/Cmd+F honours the defaultPrevented
//! and text-target gates that TreeSearchInput / ConnectionsPanel carry
//! (#2063 review) — on TableObjectView one Ctrl+F must not fire both the
//! quick filter and the tree search.
import { createPinia, setActivePinia } from "pinia";
import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The glide root renders through react-dom — the test only exercises the
// Vue-side hotkey handler, so the React tree stays stubbed.
vi.mock("react-dom/client", () => ({
  createRoot: () => ({ render: vi.fn(), unmount: vi.fn() }),
}));

// The TabStrip.test.ts precedent: the node test env has no localStorage,
// matchMedia or ResizeObserver — the theme provider reads them on mount.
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

import ResultGrid from "./ResultGrid.vue";
import { useQueryResultStore } from "../stores/queryResult";
import { useGridFilterStore } from "../stores/gridFilter";

function pressCtrlF(target?: EventTarget) {
  const ev = new KeyboardEvent("keydown", {
    key: "f",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  (target ?? window).dispatchEvent(ev);
  return ev;
}

describe("ResultGrid Ctrl+F hotkey gates (#2541)", () => {
  let wrapper: VueWrapper | undefined;

  beforeEach(() => {
    setActivePinia(createPinia());
    const query = useQueryResultStore();
    query.columns = ["id", "name"];
    query.rows = [["1", "ada"]];
    query.rowCount = 1;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    document.body.innerHTML = "";
  });

  function mountGrid() {
    wrapper = mount(ResultGrid, { attachTo: document.body });
    return useGridFilterStore();
  }

  it("Ctrl+F toggles the quick filter bar when no one claimed it", () => {
    const filter = mountGrid();
    expect(filter.showBar).toBe(false);
    pressCtrlF();
    expect(filter.showBar).toBe(true);
  });

  it("an earlier listener (tree search) claiming the key stops the grid", () => {
    const filter = mountGrid();
    // Simulate the tree-search listener that ran first: it preventDefaults
    // the key in capture phase, so the grid's bubble listener sees it
    // already prevented (dispatch from a child so capture precedes bubble).
    const host = document.createElement("div");
    document.body.appendChild(host);
    const claimer = (e: KeyboardEvent) => e.preventDefault();
    window.addEventListener("keydown", claimer, { capture: true });
    pressCtrlF(host);
    window.removeEventListener("keydown", claimer, { capture: true });
    expect(filter.showBar).toBe(false);
  });

  it("a focused text input keeps its own find semantics", () => {
    const filter = mountGrid();
    const input = document.createElement("input");
    document.body.appendChild(input);
    pressCtrlF(input);
    expect(filter.showBar).toBe(false);
    const editor = document.createElement("div");
    // jsdom never implements isContentEditable — fake it for the editor div.
    Object.defineProperty(editor, "isContentEditable", { value: true });
    document.body.appendChild(editor);
    pressCtrlF(editor);
    expect(filter.showBar).toBe(false);
  });
});