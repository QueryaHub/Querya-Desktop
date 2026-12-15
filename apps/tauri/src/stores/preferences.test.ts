import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { useShellStatusStore } from "./shellStatus";
import { usePreferencesStore } from "./preferences";

// The node test env has no localStorage, and the preferences store touches
// document.documentElement at setup (its immediate watch) (#2131).
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};
(globalThis as Record<string, unknown>).document = {
  documentElement: { style: { setProperty: () => {} } },
};

describe("usePreferencesStore reset (#2131)", () => {
  beforeEach(() => {
    mem.clear();
    setActivePinia(createPinia());
  });

  it("corrupt storage resets to defaults and names the reset", () => {
    mem.set("querya.preferences.v1", "{oops");
    const prefs = usePreferencesStore();
    expect(prefs.state.checkUpdatesOnStartup).toBe(true);
    expect(prefs.state.editorFontSize).toBe(13);
    const status = useShellStatusStore();
    expect(status.statusMessage).toContain("Preferences");
    expect(status.statusMessage).toContain("reset");
  });

  it("valid storage keeps its values", () => {
    mem.set(
      "querya.preferences.v1",
      JSON.stringify({ editorFontSize: 15, confirmDestructive: false }),
    );
    const prefs = usePreferencesStore();
    expect(prefs.state.editorFontSize).toBe(15);
    expect(prefs.state.confirmDestructive).toBe(false);
    expect(prefs.state.checkUpdatesOnStartup).toBe(true);
  });

  // #2100: the Welcome Tour's seen flag rides the preference store —
  // a fresh install defaults to unseen, a close persists it, and the
  // next store instance reads it back (the first-run auto-open gate).
  it("persists the welcome-tour seen flag", async () => {
    const prefs = usePreferencesStore();
    expect(prefs.state.hasCompletedWelcomeTour).toBe(false);
    prefs.state.hasCompletedWelcomeTour = true;
    // The debounced persist write (150ms) — wait it out.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mem.get("querya.preferences.v1") ?? "").toContain(
      '"hasCompletedWelcomeTour":true',
    );
    setActivePinia(createPinia());
    expect(usePreferencesStore().state.hasCompletedWelcomeTour).toBe(true);
  });
});

// The debounce flake: the deferred write fired after the test environment
// was torn down (localStorage gone) and vitest counted the ReferenceError
// as an unhandled error. Both halves of the fix need a pin.
describe("usePreferencesStore debounced persist teardown", () => {
  beforeEach(() => {
    mem.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("a disposed store cancels its pending write", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const prefs = usePreferencesStore(pinia);
    prefs.state.editorFontSize = 42;
    await nextTick(); // flush the watch → the 150 ms timer is pending
    disposePinia(pinia); // stops the store scope → onScopeDispose clears it
    vi.advanceTimersByTime(200);
    expect(mem.has("querya.preferences.v1")).toBe(false);
  });

  it("a leaked timer whose environment is gone is a no-op, not a throw", async () => {
    setActivePinia(createPinia());
    const prefs = usePreferencesStore();
    prefs.state.editorFontSize = 42;
    await nextTick();
    // Simulate the teardown: the global goes away with the environment.
    const g = globalThis as Record<string, unknown>;
    const stub = g.localStorage;
    delete g.localStorage;
    expect(() => vi.advanceTimersByTime(200)).not.toThrow();
    g.localStorage = stub;
    expect(mem.has("querya.preferences.v1")).toBe(false);
  });
});