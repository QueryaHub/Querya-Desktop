import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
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
});