/**
 * Builds a `QueryaTheme` from a parsed VS Code manifest — 1:1 port of
 * `lib/core/theme/parser/querya_theme_from_vscode.dart` (#2383).
 *
 * Per-key tolerance (#2383 Done-when): unknown keys are ignored (reported via
 * `onUnknownColorKey`), a bad color value skips exactly that one key, and
 * missing keys keep the type-appropriate preset (the canonical brightness
 * rule #2388 picks dark vs light defaults; a missing `type` is dark). The
 * `onDiagnostic` callback receives the "N of 17 mapped" report for
 * debuggability.
 */
import type { Color } from "./color";
import { parseVsCodeColor } from "./color";
import { applyTokenColorsToEditor } from "./applyTokenColorsToEditor";
import { editorCopyWith } from "./editorTheme";
import type { QueryaEditorTheme } from "./editorTheme";
import {
  colorsFromWorkbench,
  queryaThemeDarkDefault,
  queryaThemeLightDefault,
  type QueryaTheme,
} from "./queryaTheme";
import { themeTypeIsDark } from "./themeType";
import type { Brightness } from "./uiColors";
import { uiColorsCopyWith } from "./uiColors";
import {
  kSupportedVsCodeColorKeys,
  kVsCodeColorMap,
  type VsCodeColorMappingDiagnostic,
  type VsCodeEditorField,
  type VsCodeWorkbenchField,
} from "./vscodeColorMap";
import { VsCodeThemeManifest } from "./vscodeThemeManifest";
import { workbenchCopyWith } from "./workbenchTheme";
import type { QueryaWorkbenchTheme } from "./workbenchTheme";

export interface VsCodeThemeBuildOptions {
  /** Preset the missing keys keep their values from; defaults by `type`. */
  readonly fallback?: QueryaTheme;
  /** Debug hook: keys absent from `kVsCodeColorMap` (ignored). */
  readonly onUnknownColorKey?: (key: string) => void;
  /** Debug hook: a known key whose value failed to parse (skipped). */
  readonly onInvalidColorKey?: (key: string, value: string) => void;
  /** Receives the "N of 17 mapped" report once the pass completes. */
  readonly onDiagnostic?: (diagnostic: VsCodeColorMappingDiagnostic) => void;
}

export function buildQueryaThemeFromVsCodeManifest(
  manifest: VsCodeThemeManifest,
  options: VsCodeThemeBuildOptions = {},
): QueryaTheme {
  const isDark = themeTypeIsDark(manifest.type);
  const base =
    options.fallback ??
    (isDark ? queryaThemeDarkDefault : queryaThemeLightDefault);
  const brightness: Brightness = isDark ? "dark" : "light";

  let workbench = base.workbench;
  let editor = base.editor;
  let schemeForeground: Color | null = null;
  let schemeBackground: Color | null = null;
  let schemeCard: Color | null = null;
  let schemeBorder: Color | null = null;
  let schemeInput: Color | null = null;
  let schemeRing: Color | null = null;
  let schemeMutedForeground: Color | null = null;
  let schemeAccent: Color | null = null;

  const mappedKeys: string[] = [];
  const unknownKeys: string[] = [];
  const invalidEntries: { key: string; value: string }[] = [];

  for (const [key, value] of Object.entries(manifest.colors)) {
    const target = kVsCodeColorMap[key];
    if (target === undefined) {
      unknownKeys.push(key);
      options.onUnknownColorKey?.(key);
      continue;
    }

    let color: Color;
    try {
      color = parseVsCodeColor(value);
    } catch {
      invalidEntries.push({ key, value });
      options.onInvalidColorKey?.(key, value);
      continue;
    }
    mappedKeys.push(key);

    if (target.kind === "workbench") {
      workbench = applyWorkbenchField(workbench, target.workbench, color);
      if (target.workbench === "editorBackground") {
        editor = editorCopyWith(editor, { background: color });
      }
    } else if (target.kind === "editor") {
      editor = applyEditorField(editor, target.editor, color);
    } else {
      switch (target.colorScheme) {
        case "foreground":
          schemeForeground = color;
          break;
        case "background":
          schemeBackground = color;
          break;
        case "card":
          schemeCard = color;
          break;
        case "border":
          schemeBorder = color;
          break;
        case "input":
          schemeInput = color;
          break;
        case "ring":
          schemeRing = color;
          break;
        case "mutedForeground":
          schemeMutedForeground = color;
          break;
        case "accent":
          schemeAccent = color;
          break;
      }
    }
  }

  if (editor.background !== workbench.editorBackground) {
    editor = editorCopyWith(editor, { background: workbench.editorBackground });
  }

  let colors = colorsFromWorkbench(workbench, brightness);

  const editorForegroundChanged = editor.foreground !== base.editor.foreground;
  if (schemeForeground != null || editorForegroundChanged) {
    const fg = schemeForeground ?? editor.foreground;
    colors = uiColorsCopyWith(colors, {
      foreground: fg,
      cardForeground: fg,
      popoverForeground: fg,
    });
  }
  if (schemeBackground != null) {
    colors = uiColorsCopyWith(colors, { background: schemeBackground });
  }
  if (schemeCard != null) {
    colors = uiColorsCopyWith(colors, {
      card: schemeCard,
      popover: schemeCard,
    });
  }
  if (schemeBorder != null) {
    colors = uiColorsCopyWith(colors, { border: schemeBorder });
  }
  if (schemeInput != null) {
    colors = uiColorsCopyWith(colors, { input: schemeInput });
  }
  if (schemeRing != null) {
    colors = uiColorsCopyWith(colors, { ring: schemeRing });
  }
  if (schemeMutedForeground != null) {
    colors = uiColorsCopyWith(colors, { mutedForeground: schemeMutedForeground });
  }
  if (schemeAccent != null) {
    colors = uiColorsCopyWith(colors, { accent: schemeAccent });
  }

  if (manifest.tokenColors.length > 0) {
    editor = applyTokenColorsToEditor(editor, manifest.tokenColors);
  }

  options.onDiagnostic?.({
    mappedKeys,
    unknownKeys,
    invalidEntries,
    mappedCount: mappedKeys.length,
    totalKeys: kSupportedVsCodeColorKeys.length,
  });

  return {
    workbench,
    editor,
    brightness,
    colors,
    tokenColors: manifest.tokenColors,
  };
}

function applyWorkbenchField(
  w: QueryaWorkbenchTheme,
  field: VsCodeWorkbenchField,
  color: Color,
): QueryaWorkbenchTheme {
  switch (field) {
    case "canvas":
      return workbenchCopyWith(w, { canvas: color });
    case "surface":
      return workbenchCopyWith(w, { surface: color });
    case "sidebarBackground":
      return workbenchCopyWith(w, { sidebarBackground: color });
    case "editorBackground":
      return workbenchCopyWith(w, { editorBackground: color });
    case "borderSubtle":
      return workbenchCopyWith(w, { borderSubtle: color });
    case "accent":
      return workbenchCopyWith(w, { accent: color });
    case "mutedForeground":
      return workbenchCopyWith(w, { mutedForeground: color });
    case "gitModified":
      return workbenchCopyWith(w, { gitModified: color });
    case "gitUntracked":
      return workbenchCopyWith(w, { gitUntracked: color });
  }
}

function applyEditorField(
  e: QueryaEditorTheme,
  field: VsCodeEditorField,
  color: Color,
): QueryaEditorTheme {
  switch (field) {
    case "background":
      return editorCopyWith(e, { background: color });
    case "foreground":
      return editorCopyWith(e, { foreground: color });
    case "selection":
      return editorCopyWith(e, { selection: color });
    case "lineNumber":
      return editorCopyWith(e, { lineNumber: color });
    case "bracketMatch":
      return editorCopyWith(e, { bracketMatch: color });
    case "widgetBorder":
      return editorCopyWith(e, { widgetBorder: color });
  }
}

/**
 * Builds a `QueryaTheme` from merged VS Code `colors` on top of `fallback` —
 * port of `buildQueryaThemeFromVsCodeColors`. An empty colors map returns the
 * base theme untouched.
 */
export function buildQueryaThemeFromVsCodeColors(options: {
  brightness: Brightness;
  colors: Readonly<Record<string, string>>;
  fallback?: QueryaTheme;
}): QueryaTheme {
  const base =
    options.fallback ??
    (options.brightness === "light"
      ? queryaThemeLightDefault
      : queryaThemeDarkDefault);
  if (Object.keys(options.colors).length === 0) return base;
  const manifest = new VsCodeThemeManifest({
    type: options.brightness === "light" ? "light" : "dark",
    colors: options.colors,
  });
  return buildQueryaThemeFromVsCodeManifest(manifest, { fallback: base });
}