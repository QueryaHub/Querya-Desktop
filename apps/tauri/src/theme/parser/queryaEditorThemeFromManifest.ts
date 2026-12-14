/**
 * Builds `QueryaEditorTheme` from Querya custom `editor_colors` — 1:1 port of
 * `lib/core/theme/parser/querya_editor_theme_from_manifest.dart` (#2383).
 * Missing keys and invalid optional colors fall back to `fallback`.
 *
 * Keys of `editor_colors` that set the editor theme; the workbench keys of
 * the same map are read by `workbenchThemeFromQueryaColors`.
 */
import { parseQueryaThemeColor } from "./color";
import type { QueryaEditorTheme } from "./editorTheme";
import { editorCopyWith } from "./editorTheme";
import { knownWorkbenchColorKeys } from "./queryaWorkbenchThemeFromManifest";

/** Keys of `editor_colors` that set the editor theme. */
export const knownEditorColorKeys: ReadonlySet<string> = new Set([
  "background",
  "foreground",
  "lineHighlight",
  "selection",
  "lineNumber",
  "bracketMatch",
  "widgetBorder",
  "comment",
  "keyword",
  "string",
  "number",
  "operator",
  "function",
  "type",
]);

export function editorThemeFromQueryaColors(options: {
  colors: Readonly<Record<string, string>>;
  fallback: QueryaEditorTheme;
  /** Debug hook: keys neither the editor nor the workbench parser reads. */
  onUnknownColorKey?: (key: string) => void;
  /** Debug hook: a key whose value failed to parse (fallback kept). */
  onInvalidColorKey?: (key: string, raw: string) => void;
}): QueryaEditorTheme {
  const fallback = options.fallback;

  for (const key of Object.keys(options.colors)) {
    if (
      !knownEditorColorKeys.has(key) &&
      !knownWorkbenchColorKeys.has(key)
    ) {
      options.onUnknownColorKey?.(key);
    }
  }

  const pick = (key: string, defaultValue: number): number => {
    const raw = options.colors[key];
    if (raw === undefined) return defaultValue;
    try {
      return parseQueryaThemeColor(raw);
    } catch {
      options.onInvalidColorKey?.(key, raw);
      return defaultValue;
    }
  };

  const pickOptional = (
    key: string,
    defaultValue: number | null,
  ): number | null => {
    const raw = options.colors[key];
    if (raw === undefined) return defaultValue;
    try {
      return parseQueryaThemeColor(raw);
    } catch {
      options.onInvalidColorKey?.(key, raw);
      return defaultValue;
    }
  };

  return editorCopyWith(fallback, {
    background: pick("background", fallback.background),
    foreground: pick("foreground", fallback.foreground),
    lineHighlight: pick("lineHighlight", fallback.lineHighlight),
    selection: pick("selection", fallback.selection),
    lineNumber: pick("lineNumber", fallback.lineNumber),
    bracketMatch: pick("bracketMatch", fallback.bracketMatch),
    widgetBorder: pickOptional("widgetBorder", fallback.widgetBorder),
    comment: pick("comment", fallback.comment),
    keyword: pick("keyword", fallback.keyword),
    string: pick("string", fallback.string),
    number: pick("number", fallback.number),
    operator: pick("operator", fallback.operator),
    function: pick("function", fallback.function),
    type: pick("type", fallback.type),
  });
}