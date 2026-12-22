/**
 * Supported VS Code `colors` keys → Querya workbench / editor tokens.
 * 1:1 port of `lib/core/theme/parser/vscode_color_map.dart` (#2383): the
 * verified 17-key map. Unknown keys are ignored; see
 * `kSupportedVsCodeColorKeys` and docs/theme-import.md.
 */

/** Workbench token updated from a VS Code color key. */
export type VsCodeWorkbenchField =
  | "canvas"
  | "surface"
  | "sidebarBackground"
  | "editorBackground"
  | "borderSubtle"
  | "accent"
  | "mutedForeground"
  | "gitModified"
  | "gitUntracked";

/** Editor token updated from a VS Code color key. */
export type VsCodeEditorField =
  | "background"
  | "foreground"
  | "selection"
  | "lineNumber"
  | "bracketMatch"
  | "widgetBorder";

/** Optional direct `QueryaUiColors` fields (shadcn) beyond workbench derivation. */
export type VsCodeColorSchemeField =
  | "foreground"
  | "background"
  | "card"
  | "border"
  | "input"
  | "ring"
  | "mutedForeground"
  | "accent";

/** Maps one VS Code `colors` entry to Querya tokens. */
export type VsCodeColorTarget =
  | { readonly kind: "workbench"; readonly workbench: VsCodeWorkbenchField }
  | { readonly kind: "editor"; readonly editor: VsCodeEditorField }
  | { readonly kind: "scheme"; readonly colorScheme: VsCodeColorSchemeField };

const workbench = (
  workbenchField: VsCodeWorkbenchField,
): VsCodeColorTarget => ({ kind: "workbench", workbench: workbenchField });

const editor = (editorField: VsCodeEditorField): VsCodeColorTarget => ({
  kind: "editor",
  editor: editorField,
});

const scheme = (colorSchemeField: VsCodeColorSchemeField): VsCodeColorTarget => ({
  kind: "scheme",
  colorScheme: colorSchemeField,
});

/** VS Code key → Querya target. Keys not listed are ignored. */
export const kVsCodeColorMap: Readonly<Record<string, VsCodeColorTarget>> =
  Object.freeze({
    "editor.background": workbench("editorBackground"),
    "editor.foreground": editor("foreground"),
    "editor.selectionBackground": editor("selection"),
    "editorLineNumber.foreground": editor("lineNumber"),
    "editorBracketMatch.background": editor("bracketMatch"),
    "editorWidget.border": editor("widgetBorder"),
    "sideBar.background": workbench("sidebarBackground"),
    "sideBar.foreground": workbench("mutedForeground"),
    "activityBar.background": workbench("canvas"),
    "tab.activeBackground": workbench("surface"),
    "statusBar.background": workbench("canvas"),
    "panel.background": workbench("surface"),
    "focusBorder": workbench("accent"),
    "input.background": workbench("surface"),
    "list.hoverBackground": scheme("accent"),
    "gitDecoration.modifiedResourceForeground": workbench("gitModified"),
    "gitDecoration.untrackedResourceForeground": workbench("gitUntracked"),
  });

/** Documented subset of supported VS Code keys (stable API) — the 17 keys. */
export const kSupportedVsCodeColorKeys: readonly string[] = Object.freeze([
  "editor.background",
  "editor.foreground",
  "editor.selectionBackground",
  "editorLineNumber.foreground",
  "editorBracketMatch.background",
  "editorWidget.border",
  "sideBar.background",
  "sideBar.foreground",
  "activityBar.background",
  "tab.activeBackground",
  "statusBar.background",
  "panel.background",
  "focusBorder",
  "input.background",
  "list.hoverBackground",
  "gitDecoration.modifiedResourceForeground",
  "gitDecoration.untrackedResourceForeground",
]);

/**
 * Per-key tolerance diagnostic (#2383 Done-when): which of the supported keys
 * a `colors` map actually mapped, which keys were unknown, and which known
 * keys carried a value the hex parser rejected — "N of 17 mapped" for
 * debuggability. Built by the import pipeline (`queryaThemeFromVsCode.ts`).
 */
export interface VsCodeColorMappingDiagnostic {
  /** Supported keys whose color parsed and was applied, in `colors` order. */
  readonly mappedKeys: readonly string[];
  /** Keys absent from `kVsCodeColorMap` (ignored). */
  readonly unknownKeys: readonly string[];
  /** Supported keys whose value failed to parse (skipped, one key each). */
  readonly invalidEntries: readonly Readonly<{ key: string; value: string }>[];
  readonly mappedCount: number;
  /** `kSupportedVsCodeColorKeys.length` (17). */
  readonly totalKeys: number;
}

/** `"N of 17 mapped"` — the diagnostic line for logs and the picker. */
export function formatVsCodeColorMappingDiagnostic(
  diagnostic: VsCodeColorMappingDiagnostic,
): string {
  return `${diagnostic.mappedCount} of ${diagnostic.totalKeys} mapped`;
}