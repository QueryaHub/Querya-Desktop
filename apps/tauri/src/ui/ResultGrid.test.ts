//! #2541: the grid's window-level Ctrl/Cmd+F honours the defaultPrevented
//! and text-target gates that ConnectionsPanel carries
//! (#2063 review) — on TableObjectView one Ctrl+F must not fire both the
//! quick filter and the tree search.
import { createPinia, setActivePinia } from "pinia";
import { mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The glide root renders through react-dom — the tests exercise the
// Vue-side hotkey handler and the selection-stats wiring (#2713 f3), so
// the React tree stays stubbed; render() captures the element (props
// included) so a test can drive the editor's callbacks directly.
const renderCapture = vi.hoisted(() => ({
  els: [] as { props: Record<string, unknown> }[],
}));
vi.mock("react-dom/client", () => ({
  createRoot: () => ({
    render: (el: { props: Record<string, unknown> }) => {
      renderCapture.els.push(el);
    },
    unmount: vi.fn(),
  }),
}));

// The TabStrip.test.ts precedent: the theme provider reads matchMedia and
// localStorage on mount — jsdom ships both (the in-memory stub is
// belt-and-braces, the matchMedia guard never fires) and ResizeObserver
// comes from vitest.setup.ts (#2792).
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

import ResultGrid from "./ResultGrid.vue";
import CellInspectorDialog from "./CellInspectorDialog.vue";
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

  it("an earlier listener (sidebar filter) claiming the key stops the grid", () => {
    const filter = mountGrid();
    // Simulate the sidebar's listener that ran first: it preventDefaults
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

/* #2713 f3 — the selection calc stats ride the 60 ms debounce: the grid
   forwards the selection rects, and the SETTLED selection materialises
   the cell texts once (a drag no longer pays Σ over steps × cells). */
describe("ResultGrid selection calc bar (#2713 f3)", () => {
  let wrapper: VueWrapper | undefined;

  beforeEach(() => {
    setActivePinia(createPinia());
    renderCapture.els.length = 0;
    const query = useQueryResultStore();
    query.columns = ["a", "b"];
    query.rows = [
      ["1", "2"],
      ["3", "4"],
    ];
    query.rowCount = 2;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    document.body.innerHTML = "";
    renderCapture.els.length = 0;
  });

  /** Mount + let the rAF-coalesced render (#2284 S7+G9) hand the element
   * to the stubbed root; returns the editor's selection callback. */
  async function mountAndRender() {
    wrapper = mount(ResultGrid, { attachTo: document.body });
    await vi.advanceTimersByTimeAsync(50); // flush the rAF render
    const els = renderCapture.els;
    const el = els[els.length - 1];
    if (!el) throw new Error("ResultGrid never rendered");
    return el.props.onSelectionRectsChanged as (
      rects: { x: number; y: number; width: number; height: number }[],
    ) => void;
  }

  it("extracts once per settle — a re-drag restarts the 60 ms debounce", async () => {
    vi.useFakeTimers();
    try {
      const onSelectionRects = await mountAndRender();
      expect(
        wrapper!.find('[data-testid="grid-calc-bar"]').exists(),
      ).toBe(false);

      const all = { x: 0, y: 0, width: 2, height: 2 };
      onSelectionRects([all]);
      await vi.advanceTimersByTimeAsync(30);
      // A later drag step supersedes the pending extraction: the timer
      // restarts, so the window the FIRST extraction would have fired in
      // (t=110) passes with the bar still empty.
      onSelectionRects([all]);
      await vi.advanceTimersByTimeAsync(59);
      expect(
        wrapper!.find('[data-testid="grid-calc-bar"]').exists(),
      ).toBe(false);

      await vi.advanceTimersByTimeAsync(2);
      const bar = wrapper!.get('[data-testid="grid-calc-bar"]');
      // The settled selection materialised once: Count 4, Sum 10.
      expect(bar.get('[data-testid="calc-badge-count"]').text()).toContain("4");
      expect(bar.get('[data-testid="calc-badge-sum"]').text()).toContain("10");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an empty selection clears the stats without a timer", async () => {
    vi.useFakeTimers();
    try {
      const onSelectionRects = await mountAndRender();
      onSelectionRects([{ x: 0, y: 0, width: 2, height: 2 }]);
      await vi.advanceTimersByTimeAsync(60);
      expect(
        wrapper!.find('[data-testid="calc-badge-count"]').exists(),
      ).toBe(true);
      onSelectionRects([]);
      await nextTick(); // the immediate clear still flushes via Vue's queue
      expect(
        wrapper!.find('[data-testid="grid-calc-bar"]').exists(),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* #2863 — the inspector-close watch listed `filter.text` (a plain string on
   the store proxy) as its source: Vue warned "Invalid watch source" and the
   branch never fired. The getter source revives it — a filter edit must
   close the open inspector. */
describe("ResultGrid inspector × filter watch (#2863)", () => {
  let wrapper: VueWrapper | undefined;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    renderCapture.els.length = 0;
    const query = useQueryResultStore();
    query.columns = ["id", "name"];
    query.rows = [
      ["1", "ada"],
      ["2", "bob"],
    ];
    query.rowCount = 2;
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    document.body.innerHTML = "";
    renderCapture.els.length = 0;
    warnSpy.mockRestore();
  });

  it("mounts without an invalid-watch-source warn", () => {
    mountGrid();
    expect(warnSpy.mock.calls.map(String).join(" ")).not.toContain(
      "Invalid watch source",
    );
  });

  it("a filter edit closes the open inspector", async () => {
    vi.useFakeTimers();
    try {
      mountGrid();
      await vi.advanceTimersByTimeAsync(50); // flush the rAF render
      const els = renderCapture.els;
      const el = els[els.length - 1];
      if (!el) throw new Error("ResultGrid never rendered");
      (el.props.onCellInspect as (row: number, col: number) => void)(0, 1);
      await nextTick();
      const dialog = wrapper!.findComponent(CellInspectorDialog);
      expect(dialog.props("open")).toBe(true);

      useGridFilterStore().setText("bob");
      await nextTick();
      expect(dialog.props("open")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  function mountGrid() {
    wrapper = mount(ResultGrid, { attachTo: document.body });
    return wrapper;
  }
});

/* #2871 — the inspector is a modal over the grid, but Glide kept the focus:
   its a11y underlay re-focuses the selected cell (and its own rAF `focus()`
   follows a click), so the trap's initial focus was yanked straight back and
   Tab walked the cells BEHIND the scrim. The grid host goes `inert` while the
   modal is open — an inert subtree is not focusable, so nothing can pull focus
   out of the dialog — and the opener gets the focus back on close (the trap's
   own restore runs while the host is still inert, hence the post-flush hand
   back here). */
describe("ResultGrid cell inspector focus ownership (#2871)", () => {
  let wrapper: VueWrapper | undefined;

  beforeEach(() => {
    setActivePinia(createPinia());
    renderCapture.els.length = 0;
    const query = useQueryResultStore();
    query.columns = ["id", "name"];
    query.rows = [
      ["1", "ada"],
      ["2", "bob"],
    ];
    query.rowCount = 2;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    document.body.innerHTML = "";
    renderCapture.els.length = 0;
  });

  /** Mount + let the rAF-coalesced render hand the element to the stubbed
   * root; returns the editor's inspect callback. */
  async function mountAndRender() {
    wrapper = mount(ResultGrid, { attachTo: document.body });
    await vi.advanceTimersByTimeAsync(50);
    const els = renderCapture.els;
    const el = els[els.length - 1];
    if (!el) throw new Error("ResultGrid never rendered");
    return el.props.onCellInspect as (row: number, col: number) => void;
  }

  const hostOf = () => wrapper!.get('[data-testid="result-grid"]');

  it("inerts the grid host while the inspector is open", async () => {
    vi.useFakeTimers();
    try {
      const onCellInspect = await mountAndRender();
      expect(hostOf().attributes("inert")).toBeUndefined();
      onCellInspect(0, 1);
      await nextTick();
      expect(hostOf().attributes("inert")).toBe("true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hand the focus back to the opener on close", async () => {
    vi.useFakeTimers();
    try {
      const onCellInspect = await mountAndRender();
      const opener = document.createElement("button");
      document.body.appendChild(opener);
      opener.focus();

      onCellInspect(0, 1);
      await nextTick();
      expect(hostOf().attributes("inert")).toBe("true");

      wrapper!.findComponent(CellInspectorDialog).vm.$emit("close");
      await nextTick();
      await nextTick();
      expect(document.activeElement).toBe(opener);
      expect(hostOf().attributes("inert")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
