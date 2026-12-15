/**
 * #2593: the glass spike's bridge between @bitoflab/liquid-glass-vue and
 * the Querya theme/motion system — the package knows nothing about our
 * `data-theme`/`data-motion` attributes, so every cross it needs lives
 * here (the adoption wave reuses the same helpers).
 */
import { glassSupported } from "@bitoflab/liquid-glass-vue";
import type { QueryaMotionLevel } from "../../motion/types";

export type GlassThemeMode = "light" | "dark";

/**
 * The effective light/dark for the package's `theme` prop: our theme store
 * writes `data-theme` (removed under "system"), so system mode falls back
 * to the OS preference — the same rule glass.css's `prefers-color-scheme`
 * block follows.
 */
export function effectiveGlassTheme(): GlassThemeMode {
  const mode = document.documentElement.dataset.theme;
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

/** The package's own default frost (core `glassSettings`). */
export const GLASS_FROST_FULL = 0.35;

/**
 * The motion bridge: Full keeps the package default; Reduced/Off flatten
 * the glass to frost 0 — the glass.css lesson (motion Off/Reduced drops
 * the expensive blur, #1845). shortcut: frost 0 still leaves the shader's
 * 0.55× base blur; a true blur-0 needs the GlassOptions.blur override
 * (useGlass) — noted for the adoption wave.
 */
export function frostForMotionLevel(level: QueryaMotionLevel): number {
  return level === "full" ? GLASS_FROST_FULL : 0;
}

/**
 * GlassButton's `tint` rides the canvas `fillStyle` parser, which does not
 * resolve `var()` — read the token to a concrete colour first, so the
 * tint comes from our palette and not from the package's iOS blue.
 */
export function readTokenColor(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return value || fallback;
}

/** True when the WebGL2 refraction lens can draw; otherwise the package
 * paints its CSS `backdrop-filter` fallback. */
export function glassLensSupported(): boolean {
  return glassSupported();
}