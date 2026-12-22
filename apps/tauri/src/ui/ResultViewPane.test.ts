//! #2085: the Ctrl/Cmd+G wiring on the result view — the Groupings tab
//! toggles Grid ↔ Groupings (the Flutter results_tab's `SingleActivator
//! (keyG)` parity) and the tab strip keeps its three modes.
import { createPinia, setActivePinia } from "pinia";
import { mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { provideQueryaMotion } from "../motion";
import { useQueryResultStore } from "../stores/queryResult";
import ResultViewPane from "./ResultViewPane.vue";

// The motion provider reads matchMedia and localStorage; jsdom ships both
// (the in-memory stub is belt-and-braces, the matchMedia/ResizeObserver
// guards never fire) and ResizeObserver comes from vitest.setup.ts — the
// ConnectionsPanel / DisconnectLiveState precedents, #2792.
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
if (typeof window.ResizeObserver !== "function") {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof window.ResizeObserver;
}

const ROWS = [
  ["us", "alice", "10"],
  ["eu", "bob", "20"],
];

const TestHost = defineComponent({
  setup() {
    provideQueryaMotion();
    return () => h(ResultViewPane);
  },
});

function mountPane(columns: string[] = ["region", "name", "amount"]) {
  const query = useQueryResultStore();
  query.columns = columns;
  query.rows = ROWS;
  query.rowCount = ROWS.length;
  return mount(TestHost, {
    global: {
      stubs: {
        ResultGrid: { template: '<div data-testid="grid-stub" />' },
        GridGroupingsView: {
          props: ["columns", "rows"],
          template: '<div data-testid="groupings-stub" />',
        },
        QuickChartView: { template: '<div data-testid="charts-stub" />' },
      },
    },
  });
}

function pressG(modifiers: { ctrlKey?: boolean; metaKey?: boolean } = {}) {
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "g",
      ctrlKey: modifiers.ctrlKey ?? false,
      metaKey: modifiers.metaKey ?? false,
      bubbles: true,
    }),
  );
}

describe("ResultViewPane (#2085)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("mounts on the Grid mode with the three tabs", () => {
    const wrapper = mountPane();
    expect(wrapper.find('[data-testid="grid-stub"]').exists()).toBe(true);
    expect(
      wrapper.get('[data-testid="result-mode-grid"]').attributes("aria-selected"),
    ).toBe("true");
    expect(wrapper.find('[data-testid="result-mode-groupings"]').exists()).toBe(
      true,
    );
    wrapper.unmount();
  });

  it("Ctrl+G toggles Grid ↔ Groupings and back", async () => {
    const wrapper = mountPane();
    pressG({ ctrlKey: true });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="groupings-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="grid-stub"]').exists()).toBe(false);
    expect(
      wrapper
        .get('[data-testid="result-mode-groupings"]')
        .attributes("aria-selected"),
    ).toBe("true");

    pressG({ ctrlKey: true });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="grid-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="groupings-stub"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("Cmd+G also toggles", async () => {
    const wrapper = mountPane();
    pressG({ metaKey: true });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="groupings-stub"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("feeds the groupings view the staging-aware display rows", async () => {
    const wrapper = mountPane();
    pressG({ ctrlKey: true });
    await wrapper.vm.$nextTick();
    const stub = wrapper.findComponent(
      '[data-testid="groupings-stub"]',
    ) as unknown as { props(name: string): unknown };
    expect(stub.props("rows")).toEqual(ROWS);
    expect(stub.props("columns")).toEqual(["region", "name", "amount"]);
    wrapper.unmount();
  });

  it("ignores Ctrl+G without a loaded result set", async () => {
    const wrapper = mountPane([]);
    pressG({ ctrlKey: true });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="grid-stub"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("clicking the Groupings tab selects it", async () => {
    const wrapper = mountPane();
    await wrapper.get('[data-testid="result-mode-groupings"]').trigger("click");
    expect(wrapper.find('[data-testid="groupings-stub"]').exists()).toBe(true);
    wrapper.unmount();
  });
});