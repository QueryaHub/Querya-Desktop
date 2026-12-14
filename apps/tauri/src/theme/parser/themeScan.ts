/**
 * Loads a scanned theme file into a `QueryaTheme` — lean port of
 * `ThemeRegistryService.loadTheme`'s parse half (`theme_registry_service.dart`,
 * #2383). The result is a success/failure value, never a throw: a broken file
 * is skipped per entry at scan time and the rest of the directory still
 * loads. Caching (the LRU + scan-cache of the Dart service) belongs to the
 * store slice.
 *
 * `loadThemeFromPath` adds the async half (#2386): the injected reader +
 * `include`-chain resolution (see `includeChain.ts`) before the same
 * `loadThemeFromRaw` parse.
 */
import { resolveThemeIncludes, type ThemeFileReader } from "./includeChain";
import { queryaThemeFromManifest } from "./queryaThemeFromManifest";
import {
  buildQueryaThemeFromVsCodeManifest,
} from "./queryaThemeFromVsCode";
import { QueryaThemeManifest, QueryaThemeManifestParseException } from "./queryaThemeManifest";
import { scanThemeFile } from "./themeDefinition";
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

/**
 * The async load half (#2386): read the file through the injected reader
 * (production: `themesRead` rides the Rust command), resolve the VS Code
 * `include` chain — base layers merged FIRST, the including theme wins —
 * then load the merged document. Every failure is a message value, never a
 * throw (M5 culture): a missing file, a missing include or an unparseable
 * layer reads as a per-entry skip reason. This is what makes a zero-color
 * theme like Dark+ import with its base's full palette (Flutter has no
 * include handling and imports it nearly empty).
 *
 * `rootDir` is the themes root the chain is contained in (#2441): an
 * include that resolves outside it is a per-entry skip reason, never a
 * read of a file beyond the catalog.
 */
export async function loadThemeFromPath(
  path: string,
  readFile: ThemeFileReader,
  rootDir: string,
): Promise<ThemeLoadResult> {
  let raw: string;
  try {
    raw = await readFile(path);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  const fileName = baseNameOf(path);
  const definition = scanThemeFile(raw, { fileName });
  if (definition === null) {
    return {
      ok: false,
      message:
        "Theme file could not be parsed (invalid JSON or missing required fields).",
    };
  }
  const chain = await resolveThemeIncludes(path, raw, readFile, rootDir);
  if (!chain.ok) return { ok: false, message: chain.reason };
  const merged = scanThemeFile(chain.raw, { fileName }) ?? definition;
  return loadThemeFromRaw(chain.raw, merged);
}

function baseNameOf(path: string): string {
  const norm = path.replace(/\\/g, "/");
  return norm.slice(norm.lastIndexOf("/") + 1);
}