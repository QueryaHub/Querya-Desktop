/**
 * #2385: subscribeThemeChanges must fire for a SAME-MODE palette switch —
 * the MutationObserver filter covers `data-theme` AND `data-palette`, the
 * fade scaffolding (class swap, custom property) causes no extra repaint,
 * and the repaint path coexists with withThemeFade (one dispatch per change).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPalette, applyTheme, withThemeFade } from "../../theme/queryaTheme";
import { subscribeThemeChanges } from "./queryaGlideTheme";

// The node test env has no matchMedia (subscribeThemeChanges reads the OS
// preference) — the editorHighlightStyle.test.ts precedent supplies the stub.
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

// The test env has no localStorage (applyTheme/applyPalette write it) —
// the PreferencesDialog.test.ts precedent supplies the stub.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};

const root = document.documentElement;

/** MutationObserver delivers records as microtasks (fake timers would
 * swallow a setTimeout-based flush) — yield two ticks to be safe. */
async function flushMutations(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

let unsub: (() => void) | null = null;
let onChange = () => {};
let calls = 0;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  root.removeAttribute("data-theme");
  root.removeAttribute("data-palette");
  root.classList.remove("q-theme-anim");
  root.style.removeProperty("--q-theme-dur");
  calls = 0;
  onChange = () => {
    calls++;
  };
});

afterEach(() => {
  unsub?.();
  unsub = null;
  vi.useRealTimers();
});

describe("subscribeThemeChanges repaint signal (#2385)", () => {
  it("fires on a same-mode palette switch (data-palette, data-theme unchanged)", async () => {
    applyTheme("dark");
    unsub = subscribeThemeChanges(onChange);
    await flushMutations();
    expect(calls).toBe(0); // the initial apply is not a change

    applyPalette("catppuccin-mocha"); // same mode — data-theme stays "dark"
    await flushMutations();
    expect(calls).toBe(1);
    expect(root.getAttribute("data-theme")).toBe("dark");
  });

  it("still fires on a mode switch (regression guard)", async () => {
    applyTheme("dark");
    unsub = subscribeThemeChanges(onChange);
    applyTheme("light");
    await flushMutations();
    expect(calls).toBe(1);
  });

  it("ignores attributes outside the filter (class/style-only churn)", async () => {
    unsub = subscribeThemeChanges(onChange);
    root.setAttribute("data-unrelated", "x");
    root.classList.add("q-theme-anim");
    await flushMutations();
    expect(calls).toBe(0);
  });

  it("coexists with withThemeFade — one repaint per change, no double animation", async () => {
    applyTheme("dark");
    unsub = subscribeThemeChanges(onChange);

    withThemeFade(320, () => {
      applyTheme("light");
      applyPalette("catppuccin-mocha");
    });
    // The fade window is open; the observer batch (data-theme + data-palette
    // mutations) delivers as ONE callback — not one call per attribute.
    await flushMutations();
    expect(calls).toBe(1);
    expect(root.classList.contains("q-theme-anim")).toBe(true);

    // The fade's own scaffolding (class removal + custom property cleanup at
    // the window end) is outside the attribute filter → no second repaint.
    await vi.advanceTimersByTimeAsync(381);
    expect(calls).toBe(1);
    expect(root.classList.contains("q-theme-anim")).toBe(false);
  });

  it("unsubscribes", async () => {
    unsub = subscribeThemeChanges(onChange);
    applyPalette("a");
    await flushMutations();
    expect(calls).toBe(1);
    unsub!();
    unsub = null;
    applyPalette("b");
    await flushMutations();
    expect(calls).toBe(1);
  });
});