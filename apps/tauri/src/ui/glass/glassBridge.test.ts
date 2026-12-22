import { afterEach, describe, expect, it, vi } from "vitest";
import { glassSettings } from "@bitoflab/liquid-glass-core";
import {
  GlassMaterialVariant,
  isGlassSupported,
  setLiquidGlassEffect,
} from "tauri-plugin-liquid-glass-api";
import { nextTick, ref } from "vue";
import type { QueryaMotionLevel } from "../../motion/types";
import {
  bindGlassMotionBridge,
  bindNativeGlassChrome,
  effectiveGlassTheme,
  frostForMotionLevel,
  GLASS_FROST_FULL,
  NATIVE_GLASS_MATERIAL,
  nativeGlassTint,
  readTokenColor,
  subscribeGlassTheme,
} from "./glassBridge";

vi.mock("tauri-plugin-liquid-glass-api", () => ({
  GlassMaterialVariant: { Regular: 0, Sidebar: 16 },
  isGlassSupported: vi.fn(),
  setLiquidGlassEffect: vi.fn(),
}));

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

describe("bindGlassMotionBridge (#2612 wave 1)", () => {
  afterEach(() => {
    glassSettings.frost = GLASS_FROST_FULL;
  });

  it("keeps the sink on the motion level: Full → default, Reduced/Off → 0", async () => {
    const level = ref<QueryaMotionLevel>("full");
    const unbind = bindGlassMotionBridge(level);
    expect(glassSettings.frost).toBe(GLASS_FROST_FULL);

    level.value = "reduced";
    await nextTick();
    expect(glassSettings.frost).toBe(0);

    level.value = "off";
    await nextTick();
    expect(glassSettings.frost).toBe(0);

    unbind();
    level.value = "full";
    await nextTick();
    expect(glassSettings.frost).toBe(0); // unwatched — the sink stays
  });
});

describe("subscribeGlassTheme (#2612 wave 1)", () => {
  it("hands the effective theme on data-theme changes", async () => {
    const seen: string[] = [];
    const unsub = subscribeGlassTheme((theme) => seen.push(theme));
    root.setAttribute("data-theme", "dark");
    // MutationObserver delivers as a microtask — the two-tick yield of
    // the glide precedent (queryaGlideTheme.test.ts).
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toEqual(["dark"]);
    unsub();
  });
});

describe("bindNativeGlassChrome (#2622)", () => {
  it("attaches the pinned material with the effective theme's tint", async () => {
    vi.mocked(isGlassSupported).mockResolvedValue(true);
    vi.mocked(setLiquidGlassEffect).mockResolvedValue(undefined);
    root.setAttribute("data-theme", "dark");
    await bindNativeGlassChrome();
    expect(setLiquidGlassEffect).toHaveBeenCalledWith({
      variant: NATIVE_GLASS_MATERIAL,
      tintColor: nativeGlassTint("dark"),
    });
  });

  it("stays silent when the plugin commands do not exist (non-Tauri)", async () => {
    vi.mocked(isGlassSupported).mockRejectedValue(
      new Error("window not found"),
    );
    await expect(bindNativeGlassChrome()).resolves.toBeUndefined();
  });
});

describe("nativeGlassTint (#2622)", () => {
  it("tints dark lighter than the light fill", () => {
    // Both are near-white whispers; dark gets LESS coverage (14/255 vs
    // 31/255 alpha) so the dark chrome does not wash out the token palette.
    expect(nativeGlassTint("dark")).toBe("#ffffff14");
    expect(nativeGlassTint("light")).toBe("#ffffff1f");
  });
});

describe("NATIVE_GLASS_MATERIAL (#2622)", () => {
  it("pins the plugin default — Regular", () => {
    expect(NATIVE_GLASS_MATERIAL).toBe(GlassMaterialVariant.Regular);
    expect(NATIVE_GLASS_MATERIAL).toBe(0);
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