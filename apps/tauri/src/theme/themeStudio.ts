/**
 * #2390: the Theme Studio draft — the editable `querya.theme.v1` model the
 * Studio dialog mounts against (port of `theme_editor_draft.dart` +
 * `theme_editor_loader.dart`, minus the flutter lossy re-export wart).
 *
 * The wart: Flutter's `fromQueryaTheme` wrote only the 10 MVP fields, so
 * re-exporting a preset/vscode-sourced draft dropped every other token. The
 * Tauri export writes the FULL token set — every `shadcn_colors` and
 * `editor_colors` key the v1 schema can express — and the round-trip test
 * (themeStudio.test.ts) pins export → import → identical palette.
 *
 * `tokenColors` are carried through untouched (the Studio edits colors, not
 * syntax rules — Flutter parity); `workbench.shadow` has no v1 key, so it
 * rides the preset fallback on re-import.
 */
import { themesRead, type ThemeEntry } from "../api/themes";
import type { Color } from "./parser/color";
import { formatQueryaThemeColor, parseQueryaThemeColor } from "./parser/color";
import type { QueryaTheme } from "./parser/queryaTheme";
import {
  QueryaThemeManifest,
  type QueryaThemeType,
} from "./parser/queryaThemeManifest";
import { queryaThemeFromManifest } from "./parser/queryaThemeFromManifest";
import type { TokenColorRule } from "./parser/vscodeThemeManifest";

/** One editable color of the Studio — a `querya.theme.v1` map entry. */
export interface ThemeStudioField {
  /** The v1 map the key belongs to (the wire section, not the UI group). */
  readonly section: "shadcn_colors" | "editor_colors";
  /** UI grouping only: editor tokens and workbench chrome share one map. */
  readonly group: "interface" | "editor" | "workbench";
  readonly key: string;
  readonly label: string;
}

function field(
  section: ThemeStudioField["section"],
  group: ThemeStudioField["group"],
  key: string,
  label: string,
): ThemeStudioField {
  return { section, group, key, label };
}

/**
 * The full editable vocabulary — every key `queryaThemeColorScheme.ts`,
 * `queryaEditorThemeFromManifest.ts` and
 * `queryaWorkbenchThemeFromManifest.ts` read. A key added to the v1 maps
 * belongs here too (the completeness test in themeStudio.test.ts pins it).
 */
export const STUDIO_FIELDS: readonly ThemeStudioField[] = [
  // shadcn_colors — the interface palette.
  field("shadcn_colors", "interface", "background", "Background"),
  field("shadcn_colors", "interface", "foreground", "Foreground"),
  field("shadcn_colors", "interface", "card", "Card"),
  field("shadcn_colors", "interface", "cardForeground", "Card text"),
  field("shadcn_colors", "interface", "popover", "Popover"),
  field("shadcn_colors", "interface", "popoverForeground", "Popover text"),
  field("shadcn_colors", "interface", "primary", "Primary"),
  field("shadcn_colors", "interface", "primaryForeground", "Primary text"),
  field("shadcn_colors", "interface", "secondary", "Secondary"),
  field("shadcn_colors", "interface", "secondaryForeground", "Secondary text"),
  field("shadcn_colors", "interface", "muted", "Muted"),
  field("shadcn_colors", "interface", "mutedForeground", "Muted text"),
  field("shadcn_colors", "interface", "accent", "Accent"),
  field("shadcn_colors", "interface", "accentForeground", "Accent text"),
  field("shadcn_colors", "interface", "destructive", "Destructive"),
  field("shadcn_colors", "interface", "destructiveForeground", "Destructive text"),
  field("shadcn_colors", "interface", "border", "Border"),
  field("shadcn_colors", "interface", "input", "Input"),
  field("shadcn_colors", "interface", "ring", "Ring"),
  field("shadcn_colors", "interface", "chart1", "Chart 1"),
  field("shadcn_colors", "interface", "chart2", "Chart 2"),
  field("shadcn_colors", "interface", "chart3", "Chart 3"),
  field("shadcn_colors", "interface", "chart4", "Chart 4"),
  field("shadcn_colors", "interface", "chart5", "Chart 5"),
  // editor_colors — the syntax surface tokens.
  field("editor_colors", "editor", "background", "Editor background"),
  field("editor_colors", "editor", "foreground", "Editor text"),
  field("editor_colors", "editor", "lineHighlight", "Line highlight"),
  field("editor_colors", "editor", "selection", "Selection"),
  field("editor_colors", "editor", "lineNumber", "Line numbers"),
  field("editor_colors", "editor", "bracketMatch", "Bracket match"),
  field("editor_colors", "editor", "widgetBorder", "Widget border"),
  field("editor_colors", "editor", "comment", "Comment"),
  field("editor_colors", "editor", "keyword", "Keyword"),
  field("editor_colors", "editor", "string", "String"),
  field("editor_colors", "editor", "number", "Number"),
  field("editor_colors", "editor", "operator", "Operator"),
  field("editor_colors", "editor", "function", "Function"),
  field("editor_colors", "editor", "type", "Type"),
  // editor_colors — the workbench chrome tokens.
  field("editor_colors", "workbench", "canvas", "Canvas"),
  field("editor_colors", "workbench", "surface", "Surface"),
  field("editor_colors", "workbench", "sidebarBackground", "Sidebar background"),
  field("editor_colors", "workbench", "editorBackground", "Editor chrome"),
  field("editor_colors", "workbench", "mutedForeground", "Muted labels"),
  field("editor_colors", "workbench", "accent", "Brand accent"),
  field("editor_colors", "workbench", "onAccent", "Text on accent"),
  field("editor_colors", "workbench", "borderSubtle", "Subtle border"),
  field("editor_colors", "workbench", "destructive", "Destructive emphasis"),
  field("editor_colors", "workbench", "success", "Success"),
  field("editor_colors", "workbench", "warning", "Warning"),
  field("editor_colors", "workbench", "gitModified", "Git modified"),
  field("editor_colors", "workbench", "gitUntracked", "Git untracked"),
];

/** The mutable Studio draft — the export's in-memory `querya.theme.v1`. */
export interface ThemeStudioDraft {
  id: string;
  name: string;
  type: QueryaThemeType;
  shadcnColors: Record<string, string>;
  editorColors: Record<string, string>;
  tokenColors: readonly TokenColorRule[];
  description: string | null;
  author: string | null;
  version: string | null;
  homepage: string | null;
  license: string | null;
  preview: string | null;
  tags: readonly string[];
  /**
   * True when the draft has no `querya.theme.v1` file behind it (a preset
   * or a vscode import) — the export writes a copy with a suffixed id, the
   * Flutter `forExport` contract.
   */
  readOnlySource: boolean;
}

/** Draft from a parsed manifest — full fidelity, the file stays the source. */
export function studioDraftFromManifest(
  manifest: QueryaThemeManifest,
): ThemeStudioDraft {
  return {
    id: manifest.id,
    name: manifest.name,
    type: manifest.type,
    shadcnColors: { ...manifest.shadcnColors },
    editorColors: { ...manifest.editorColors },
    // #2731 #16: clone — deep per rule (array AND elements incl. scopes),
    // so even an in-place draft.tokenColors[0].x = … cannot write through
    // to the parsed file (#2784: a shallow [...arr] only isolated
    // array-level reassignment; readonly guards element-level writes).
    tokenColors: manifest.tokenColors.map((t) => ({ ...t, scopes: [...t.scopes] })),
    description: manifest.description,
    author: manifest.author,
    version: manifest.version,
    homepage: manifest.homepage,
    license: manifest.license,
    preview: manifest.preview,
    tags: [...manifest.tags],
    readOnlySource: false,
  };
}

/**
 * Draft from an applied `QueryaTheme` — THE WART FIX: every key of both v1
 * color maps is written (the flutter draft kept the 10 MVP fields only).
 * `widgetBorder` is null-able in the model with no manifest value when null
 * — the key is skipped and the parser's fallback keeps it null.
 *
 * Values write through `formatQueryaThemeColor` (alpha-FIRST 8-digit order)
 * so the export re-reads identically — `formatVsCodeColor`'s alpha-last
 * order would flip the channels of every translucent token.
 */
export function studioDraftFromTheme(options: {
  id: string;
  name: string;
  theme: QueryaTheme;
}): ThemeStudioDraft {
  const { theme } = options;
  const hex = (c: Color) => formatQueryaThemeColor(c);
  const colors = theme.colors;
  const shadcnColors: Record<string, string> = {
    background: hex(colors.background),
    foreground: hex(colors.foreground),
    card: hex(colors.card),
    cardForeground: hex(colors.cardForeground),
    popover: hex(colors.popover),
    popoverForeground: hex(colors.popoverForeground),
    primary: hex(colors.primary),
    primaryForeground: hex(colors.primaryForeground),
    secondary: hex(colors.secondary),
    secondaryForeground: hex(colors.secondaryForeground),
    muted: hex(colors.muted),
    mutedForeground: hex(colors.mutedForeground),
    accent: hex(colors.accent),
    accentForeground: hex(colors.accentForeground),
    destructive: hex(colors.destructive),
    destructiveForeground: hex(colors.destructiveForeground),
    border: hex(colors.border),
    input: hex(colors.input),
    ring: hex(colors.ring),
    chart1: hex(colors.chart1),
    chart2: hex(colors.chart2),
    chart3: hex(colors.chart3),
    chart4: hex(colors.chart4),
    chart5: hex(colors.chart5),
  };
  const editorColors: Record<string, string> = {
    background: hex(theme.editor.background),
    foreground: hex(theme.editor.foreground),
    lineHighlight: hex(theme.editor.lineHighlight),
    selection: hex(theme.editor.selection),
    lineNumber: hex(theme.editor.lineNumber),
    bracketMatch: hex(theme.editor.bracketMatch),
    ...(theme.editor.widgetBorder != null
      ? { widgetBorder: hex(theme.editor.widgetBorder) }
      : {}),
    comment: hex(theme.editor.comment),
    keyword: hex(theme.editor.keyword),
    string: hex(theme.editor.string),
    number: hex(theme.editor.number),
    operator: hex(theme.editor.operator),
    function: hex(theme.editor.function),
    type: hex(theme.editor.type),
    canvas: hex(theme.workbench.canvas),
    surface: hex(theme.workbench.surface),
    sidebarBackground: hex(theme.workbench.sidebarBackground),
    editorBackground: hex(theme.workbench.editorBackground),
    mutedForeground: hex(theme.workbench.mutedForeground),
    accent: hex(theme.workbench.accent),
    onAccent: hex(theme.workbench.onAccent),
    borderSubtle: hex(theme.workbench.borderSubtle),
    destructive: hex(theme.workbench.destructive),
    success: hex(theme.workbench.success),
    warning: hex(theme.workbench.warning),
    gitModified: hex(theme.workbench.gitModified),
    gitUntracked: hex(theme.workbench.gitUntracked),
  };
  return {
    id: options.id,
    name: options.name,
    // The canonical brightness rule (#2388): the theme model only knows
    // brightness, so a theme-source draft exports dark or light.
    type: theme.brightness === "light" ? "light" : "dark",
    shadcnColors,
    editorColors,
    // #2731 #16: deep clone, no write-through (#2784 — elements included).
    tokenColors: theme.tokenColors.map((t) => ({ ...t, scopes: [...t.scopes] })),
    description: null,
    author: null,
    version: null,
    homepage: null,
    license: null,
    preview: null,
    tags: [],
    readOnlySource: true,
  };
}

/**
 * The loader (Flutter `ThemeEditorLoader.fromController`): a scanned
 * `queryaCustom` entry loads its manifest (full fidelity — tokenColors,
 * metadata); anything else (no selection, vscode import, unreadable file)
 * drafts from the applied theme.
 */
export async function loadThemeStudioDraft(options: {
  entry: ThemeEntry | null;
  theme: QueryaTheme;
  read?: (path: string) => Promise<string>;
}): Promise<ThemeStudioDraft> {
  const { entry, theme } = options;
  const read = options.read ?? themesRead;

  if (entry != null && entry.format === "queryaCustom") {
    try {
      const manifest = QueryaThemeManifest.fromJsonString(
        await read(entry.path),
      );
      return studioDraftFromManifest(manifest);
    } catch {
      // A broken source falls through to the theme draft — the Flutter
      // loader's catch-and-degrade, minus the crash.
    }
  }

  const isLight = theme.brightness === "light";
  return studioDraftFromTheme({
    id: entry?.id ?? (isLight ? "querya-light" : "querya-dark"),
    name: entry?.name ?? (isLight ? "Querya Light" : "Querya Dark"),
    theme,
  });
}

function mapOf(
  draft: ThemeStudioDraft,
  field: ThemeStudioField,
): Record<string, string> {
  return field.section === "shadcn_colors"
    ? draft.shadcnColors
    : draft.editorColors;
}

/** Current hex of one field, or null when the map has no such key. */
export function studioFieldHex(
  draft: ThemeStudioDraft,
  field: ThemeStudioField,
): string | null {
  return mapOf(draft, field)[field.key] ?? null;
}

/** Edits one field — the value normalizes to the v1 hex form on write. */
export function studioSetFieldHex(
  draft: ThemeStudioDraft,
  field: ThemeStudioField,
  raw: string,
): boolean {
  try {
    const color = parseQueryaThemeColor(raw);
    mapOf(draft, field)[field.key] = formatQueryaThemeColor(color);
    return true;
  } catch {
    return false;
  }
}

export function studioDraftToManifest(
  draft: ThemeStudioDraft,
): QueryaThemeManifest {
  return new QueryaThemeManifest({
    id: draft.id,
    name: draft.name,
    type: draft.type,
    shadcnColors: draft.shadcnColors,
    editorColors: draft.editorColors,
    tokenColors: draft.tokenColors,
    description: draft.description,
    author: draft.author,
    version: draft.version,
    homepage: draft.homepage,
    license: draft.license,
    preview: draft.preview,
    tags: draft.tags,
  });
}

/** The draft as a live `QueryaTheme` — the preview rides this. */
export function studioDraftToTheme(draft: ThemeStudioDraft): QueryaTheme {
  return queryaThemeFromManifest(studioDraftToManifest(draft));
}

/**
 * The export copy (Flutter `forExport`): a readOnlySource draft exports as
 * `"<id>-edited"` / `"<name> (edited)"` with a version fallback; a file
 * source keeps its identity.
 */
export function studioExportDraft(draft: ThemeStudioDraft): ThemeStudioDraft {
  if (!draft.readOnlySource) return draft;
  return {
    ...draft,
    id: `${draft.id}-edited`,
    name: `${draft.name} (edited)`,
    version: draft.version ?? "1.0.0",
    readOnlySource: false,
  };
}

/**
 * The export JSON — `querya.theme.v1`, round-trip-validated (the exported
 * string must re-parse, Flutter `_exportDraft` parity) before the dialog
 * hands it to the save dialog.
 */
export function studioExportJson(draft: ThemeStudioDraft): string {
  const json = studioDraftToManifest(studioExportDraft(draft)).toJsonString();
  QueryaThemeManifest.fromJsonString(json); // validate the wire before the write
  return json;
}

/** The export's suggested filename base (`<id>.json`). */
export function studioExportId(draft: ThemeStudioDraft): string {
  return studioExportDraft(draft).id;
}