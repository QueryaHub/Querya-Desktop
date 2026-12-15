/**
 * #2593: the glass spike's bridge between @bitoflab/liquid-glass and
 * the Querya theme/motion system — the package knows nothing about our
 * `data-theme`/`data-motion` attributes, so every cross it needs lives
 * here (the adoption wave reuses the same helpers).
 *
 * #2612 wave 1: the app-level half moved here from the spike —
 * `bindGlassMotionBridge` keeps `glassSettings.frost` on the motion
 * setting (Reduced/Off → frost 0), `subscribeGlassTheme` the theme
 * half. Imports come from `liquid-glass-core` (same modules the vue
 * entry re-exports) so production code never pulls the package's
 * 257 kB CSS sheet — that stays in the dev-only spike chunk.
 */
import { glassSettings, glassSupported } from "@bitoflab/liquid-glass-core";
import { watch, type Ref } from "vue";
import type { QueryaMotionLevel } from "../../motion/types";
import { subscribeThemeChanges } from "../glide/queryaGlideTheme";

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

/**
 * #2612 wave 1: the app-level motion bridge — keeps the package's frost
 * sink on the app's motion level (Full → package default, Reduced/Off → 0,
 * the glass.css lesson). Called once at boot; returns the unwatch.
 * shortcut: frost 0 still leaves the shader's 0.55× base blur — a true
 * blur-0 needs the GlassOptions.blur override (useGlass), same note as
 * `frostForMotionLevel`.
 */
export function bindGlassMotionBridge(level: Ref<QueryaMotionLevel>): () => void {
  const apply = () => {
    glassSettings.frost = frostForMotionLevel(level.value);
  };
  apply();
  return watch(level, apply);
}

/**
 * #2612 wave 1: the app-level theme bridge — `subscribeThemeChanges`
 * (data-theme attribute + the OS media query) re-read on every change and
 * hands the effective light/dark to the callback, so every GlassSurface
 * consumer wires the same rule instead of re-deriving it.
 */
export function subscribeGlassTheme(
  onChange: (theme: GlassThemeMode) => void,
): () => void {
  return subscribeThemeChanges(() => onChange(effectiveGlassTheme()));
}