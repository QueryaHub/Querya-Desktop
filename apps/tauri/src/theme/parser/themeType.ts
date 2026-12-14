/**
 * Canonical hc brightness rule (#2388) — port of `themeTypeIsDark` from
 * `lib/core/theme/theme_definition.dart` (merge #2404), the single source of
 * truth shared by every registry scan site: a theme is dark unless its type
 * is exactly `light` (case-insensitive, surrounding whitespace ignored).
 * `dark`, `hc` and `hcLight` all map to dark — a missing type (VS Code themes
 * without `type`) also maps to dark, matching the builder fallback. See
 * docs/theme-custom-json.md, «Canonical brightness rule (#2388)».
 */
export function themeTypeIsDark(type: string | null | undefined): boolean {
  if (type == null) return true;
  return type.trim().toLowerCase() !== "light";
}