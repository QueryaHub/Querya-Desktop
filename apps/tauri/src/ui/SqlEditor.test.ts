//! #2384: the syntax HighlightStyle swap must land at the END of the theme
//! fade window — the #1358 final-frame analog. A per-frame or mid-fade
//! reconfigure is the #2288-style jank this guards against, and rapid
//! toggles must coalesce into one dispatch.
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SqlEditor from "./SqlEditor.vue";
import { applyTheme, withThemeFade } from "../theme/queryaTheme";

// applyTheme writes localStorage and subscribeThemeChanges reads the OS
// preference through matchMedia; jsdom ships both — the in-memory stub is
// belt-and-braces, the matchMedia guard never fires (the
// PreferencesDialog.test.ts / ConnectionsPanel.test.ts precedents, #2792).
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

let wrappers: VueWrapper[] = [];

function mountEditor(): VueWrapper {
  const w = mount(SqlEditor, {
    props: { modelValue: "SELECT 1 AS n" },
    attachTo: document.body,
  });
  wrappers.push(w);
  return w;
}

function contentHtml(w: VueWrapper): string {
  return w
    .find("[data-testid=sql-editor]")
    .element.querySelector(".cm-content")!
    .innerHTML;
}

beforeEach(() => {
  vi.useFakeTimers();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.removeProperty("--q-theme-dur");
  applyTheme("dark");
});

afterEach(() => {
  for (const w of wrappers) w.unmount();
  wrappers = [];
  document.documentElement.style.removeProperty("--q-theme-dur");
  vi.useRealTimers();
});

describe("SqlEditor theme swap (#2384)", () => {
  it("swaps the HighlightStyle at the end of the fade window, not mid-fade", async () => {
    const w = mountEditor();
    // Let CM6's first parse/highlight pass run (rAF-driven under fake
    // timers) so the baseline already carries style classes.
    await vi.advanceTimersByTimeAsync(100);
    const before = contentHtml(w);
    expect(before).toContain("class=");

    withThemeFade(320, () => applyTheme("light"));
    await flushPromises(); // the MutationObserver microtask schedules the swap

    await vi.advanceTimersByTimeAsync(160);
    expect(contentHtml(w)).toBe(before); // mid-fade: untouched
    await vi.advanceTimersByTimeAsync(161);
    expect(contentHtml(w)).not.toBe(before); // final frame: swapped
  });

  it("swaps immediately when the fade is disabled", async () => {
    const w = mountEditor();
    await vi.advanceTimersByTimeAsync(100);
    const before = contentHtml(w);

    // No withThemeFade window: --q-theme-dur stays unset → dur 0.
    applyTheme("light");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1);
    expect(contentHtml(w)).not.toBe(before);
  });

  it("coalesces rapid theme toggles into one swap", async () => {
    const w = mountEditor();
    await vi.advanceTimersByTimeAsync(100);
    const before = contentHtml(w);

    withThemeFade(320, () => applyTheme("light"));
    await flushPromises();
    await vi.advanceTimersByTimeAsync(100);
    // A second toggle restarts the window — the first deadline must not
    // fire mid-window (one dispatch, at the LAST window's end).
    withThemeFade(320, () => applyTheme("dark"));
    await flushPromises();
    await vi.advanceTimersByTimeAsync(319);
    expect(contentHtml(w)).toBe(before);
    await vi.advanceTimersByTimeAsync(2);
    expect(contentHtml(w)).not.toBe(before);
  });
});
describe("format shortcut (#2080)", () => {
  function pressFormat(w: VueWrapper, key: string) {
    w.find("[data-testid=sql-editor]")
      .element.querySelector(".cm-content")!
      .dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          shiftKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
  }

  it("Shift+Alt+F emits format", async () => {
    const w = mountEditor();
    await vi.advanceTimersByTimeAsync(10);
    pressFormat(w, "F");
    expect(w.emitted("format")).toHaveLength(1);
  });

  it("macOS Option+F (ƒ) emits the same format", async () => {
    const w = mountEditor();
    await vi.advanceTimersByTimeAsync(10);
    pressFormat(w, "ƒ");
    expect(w.emitted("format")).toHaveLength(1);
  });

  it("a bare F does not", async () => {
    const w = mountEditor();
    await vi.advanceTimersByTimeAsync(10);
    pressFormat(w, "f");
    expect(w.emitted("format")).toBeUndefined();
  });
});

describe("history shortcut (#2081)", () => {
  function press(w: VueWrapper, init: KeyboardEventInit) {
    w.find("[data-testid=sql-editor]")
      .element.querySelector(".cm-content")!
      .dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  }

  it("Ctrl+H emits history", async () => {
    const w = mountEditor();
    await vi.advanceTimersByTimeAsync(10);
    press(w, { key: "h", ctrlKey: true });
    expect(w.emitted("history")).toHaveLength(1);
  });

  it("a bare H does not", async () => {
    const w = mountEditor();
    await vi.advanceTimersByTimeAsync(10);
    press(w, { key: "h" });
    expect(w.emitted("history")).toBeUndefined();
  });
});
