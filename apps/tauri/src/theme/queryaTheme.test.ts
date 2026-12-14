/**
 * #2385: the data-palette repaint signal — the theme application writes the
 * active palette id as `data-palette` (and persists it) so canvas consumers
 * get a same-mode repaint trigger the mode-only `data-theme` cannot.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyPalette,
  applyTheme,
  initTheme,
  readStoredPalette,
} from "./queryaTheme";

// The test env has no localStorage (applyTheme/applyPalette write it) —
// the PreferencesDialog.test.ts precedent supplies the stub.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-palette");
});

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-palette");
});

describe("applyPalette (#2385)", () => {
  it("sets data-palette and persists the id", () => {
    applyPalette("catppuccin-mocha");
    expect(document.documentElement.getAttribute("data-palette")).toBe(
      "catppuccin-mocha",
    );
    expect(readStoredPalette()).toBe("catppuccin-mocha");
  });

  it("clears the attribute and storage on null", () => {
    applyPalette("catppuccin-mocha");
    applyPalette(null);
    expect(document.documentElement.hasAttribute("data-palette")).toBe(false);
    expect(readStoredPalette()).toBeNull();
  });

  it("leaves data-theme untouched (palette and mode are orthogonal)", () => {
    applyTheme("dark");
    applyPalette("solarized-dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.getAttribute("data-palette")).toBe(
      "solarized-dark",
    );
  });

  it("initTheme restores a persisted palette on startup", () => {
    applyPalette("nord");
    // Simulate a reload: storage survives, the DOM attribute does not.
    document.documentElement.removeAttribute("data-palette");
    initTheme();
    expect(document.documentElement.getAttribute("data-palette")).toBe("nord");
  });
});