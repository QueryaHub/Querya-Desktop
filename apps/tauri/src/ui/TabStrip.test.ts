//! #2471: closing the FOCUSED tab must not drop focus into <body> — the
//! roving-tabindex strip (#2146) restores focus on the store's fallback tab.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { provideQueryaMotion } from "../motion";
import { useWorkspaceStore } from "../stores/workspace";
import TabStrip from "./TabStrip.vue";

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

const TestHost = defineComponent({
  setup() {
    provideQueryaMotion();
    return () => h(TabStrip);
  },
});

describe("TabStrip focus restore on close (#2471)", () => {
  let wrapper: VueWrapper;

  beforeEach(async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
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

  function tabButton(id: string) {
    return wrapper.get(`[data-testid="tab-${id}"]`);
  }

  it("closing the focused tab focuses the fallback tab", async () => {
    const ws = useWorkspaceStore();
    const tab2 = ws.addTab();
    const tab3 = ws.addTab();
    await flushPromises();

    // Keyboard user sits on the last tab's close button.
    const wrap = tabButton(tab3.id).element.parentElement!;
    const closeBtn = wrap.querySelector<HTMLElement>("[data-testid='tab-close']")!;
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);

    await closeBtn.click();
    await flushPromises();

    // The close button is gone — focus lands on the store's fallback tab
    // (the previous one), not <body>.
    expect(document.activeElement).toBe(tabButton(tab2.id).element);
  });

  it("closing the last tab focuses the replacement welcome tab", async () => {
    const ws = useWorkspaceStore();
    const only = ws.tabs[0]!; // the seeded Welcome tab
    const wrap = tabButton(only.id).element.parentElement!;
    const closeBtn = wrap.querySelector<HTMLElement>("[data-testid='tab-close']")!;
    closeBtn.focus();
    await closeBtn.click();
    await flushPromises();
    const replacement = ws.tabs[0]!;
    expect(replacement.id).not.toBe(only.id);
    expect(document.activeElement).toBe(tabButton(replacement.id).element);
  });

  it("closing a background tab keeps focus where it is", async () => {
    const ws = useWorkspaceStore();
    const tab2 = ws.addTab();
    const tab3 = ws.addTab();
    await flushPromises();
    ws.activate(tab2.id);
    await flushPromises();

    // Focus sits on the ACTIVE tab; close a background tab's × button.
    const before = tabButton(tab2.id).element as HTMLElement;
    before.focus();
    expect(document.activeElement).toBe(before);
    const wrap3 = tabButton(tab3.id).element.parentElement!;
    const closeBtn3 =
      wrap3.querySelector<HTMLElement>("[data-testid='tab-close']")!;
    await closeBtn3.click();
    await flushPromises();
    expect(document.activeElement).toBe(before);
  });
});