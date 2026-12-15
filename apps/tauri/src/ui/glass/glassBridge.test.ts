import { afterEach, describe, expect, it } from "vitest";
import {
  effectiveGlassTheme,
  frostForMotionLevel,
  GLASS_FROST_FULL,
  readTokenColor,
} from "./glassBridge";

// matchMedia stub — the SqlEditor.test.ts / PreferencesDialog.test.ts
// precedent (subscribeThemeChanges reads the OS preference).
if (typeof window.matchMedia !== "function") {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const root = document.documentElement;
const cleanups: Array<() => void> = [];
afterEach(() => {
  root.removeAttribute("data-theme");
  while (cleanups.length) cleanups.pop()?.();
});

function setSystemDark(matches: boolean) {
  const original = window.matchMedia;
  cleanups.push(() => {
    window.matchMedia = original;
  });
  window.matchMedia = ((query: string) => ({
    matches: query.includes("dark") ? matches : false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

describe("effectiveGlassTheme", () => {
  it("follows the data-theme attribute", () => {
    root.setAttribute("data-theme", "light");
    expect(effectiveGlassTheme()).toBe("light");
    root.setAttribute("data-theme", "dark");
    expect(effectiveGlassTheme()).toBe("dark");
  });

  it("falls back to the OS preference under system mode", () => {
    root.removeAttribute("data-theme");
    setSystemDark(true);
    expect(effectiveGlassTheme()).toBe("dark");
    setSystemDark(false);
    expect(effectiveGlassTheme()).toBe("light");
  });
});

describe("frostForMotionLevel", () => {
  it("keeps the package default on Full and flattens Reduced/Off (#2593)", () => {
    expect(frostForMotionLevel("full")).toBe(GLASS_FROST_FULL);
    expect(frostForMotionLevel("reduced")).toBe(0);
    expect(frostForMotionLevel("off")).toBe(0);
  });
});

describe("readTokenColor", () => {
  it("reads the resolved token value", () => {
    root.style.setProperty("--q-test-token", "#123456");
    cleanups.push(() => root.style.removeProperty("--q-test-token"));
    expect(readTokenColor("--q-test-token", "#000000")).toBe("#123456");
  });

  it("falls back when the token is unset", () => {
    expect(readTokenColor("--q-test-missing", "fallback")).toBe("fallback");
  });
});