/**
 * Loads a scanned theme file into a `QueryaTheme` — lean port of
 * `ThemeRegistryService.loadTheme`'s parse half (`theme_registry_service.dart`,
 * #2383). The result is a success/failure value, never a throw: a broken file
 * is skipped per entry at scan time and the rest of the directory still
 * loads. Caching (the LRU + scan-cache of the Dart service) belongs to the
 * store slice.
 */
import { queryaThemeFromManifest } from "./queryaThemeFromManifest";
import {
  buildQueryaThemeFromVsCodeManifest,
} from "./queryaThemeFromVsCode";
import { QueryaThemeManifest, QueryaThemeManifestParseException } from "./queryaThemeManifest";
import type { ScannedThemeDefinition } from "./themeDefinition";
import type { QueryaTheme } from "./queryaTheme";
import { VsCodeThemeManifest, VsCodeThemeParseException } from "./vscodeThemeManifest";

export type ThemeLoadResult =
  | { readonly ok: true; readonly theme: QueryaTheme }
  | { readonly ok: false; readonly message: string };

export function loadThemeFromRaw(
  raw: string,
  definition: ScannedThemeDefinition,
): ThemeLoadResult {
  try {
    if (definition.format === "queryaCustom") {
      const manifest = QueryaThemeManifest.fromJsonString(raw);
      return { ok: true, theme: queryaThemeFromManifest(manifest) };
    }
    const manifest = VsCodeThemeManifest.fromJsonString(raw);
    if (Object.keys(manifest.colors).length === 0) {
      return {
        ok: false,
        message: 'Theme file has no "colors" section to import.',
      };
    }
    return {
      ok: true,
      theme: buildQueryaThemeFromVsCodeManifest(manifest),
    };
  } catch (e) {
    if (e instanceof QueryaThemeManifestParseException) {
      return { ok: false, message: e.message };
    }
    if (e instanceof VsCodeThemeParseException) {
      return { ok: false, message: e.message };
    }
    return { ok: false, message: "Failed to load theme." };
  }
}