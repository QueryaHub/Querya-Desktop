/**
 * CM6 HighlightStyle bridge (#2384) — maps the seven `QueryaEditorTheme`
 * syntax groups (comment, keyword, string, number, operator, function, type)
 * onto the `@lezer/highlight` tags `@codemirror/lang-sql` emits. This is the
 * Shiki-free path the issue picks: the parser slice (#2383) folds VS Code
 * `tokenColors` into the editor groups (`applyTokenColorsToEditor`, driven by
 * the longest-prefix `TokenStyleResolver`), and this bridge paints those
 * groups as a CM6 `HighlightStyle` that SqlEditor swaps through a
 * `Compartment` at the end of the theme fade window.
 *
 * Port notes (flutter → TS parity decisions):
 * - The fold is color-only: Dart `apply_token_colors_to_editor.dart` drops
 *   `fontStyle`, so italic/bold/underline never reach the HighlightStyle.
 * - `lang-sql` tags identifiers as plain `name` — there is no function tag to
 *   paint, so the `function` group has no SQL mapping (it reaches JSON/other
 *   languages through their own tag sets). `Type` maps to `typeName`, and
 *   `Bool`/`Null` follow the default highlighter config's
 *   `constant.language` → keyword-group mapping.
 * - VS Code's `semanticHighlighting` flag is dropped at parse time (the
 *   manifest keeps no field for it, matching the Dart parser): there is no
 *   LSP renderer in the Tauri app yet, so semantic tokens have nothing to
 *   ride on. When that slice lands, semantic token styles need their own
 *   HighlightStyle.
 * - The runtime theme source is the dark/light preset pair until a theme is
 *   applied; an imported `QueryaTheme` feeds the same bridge through
 *   `theme.editor` (already folded with `tokenColors`) via
 *   `setEditorThemeSource` — the theme store (#2439) sets it on apply and
 *   clears it on `clearSelection`.
 */
import { HighlightStyle } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { formatVsCodeColor } from "./parser/color";
import type { Color } from "./parser/color";
import {
  queryaEditorDarkDefault,
  queryaEditorLightDefault,
} from "./parser/editorTheme";
import type { QueryaEditorTheme } from "./parser/editorTheme";

/** True when the applied theme is dark: `data-theme` wins, matchMedia only
 * fills the unset (system) case — the #2247 resolution QuickChartView uses. */
export function effectiveDark(): boolean {
  const t = document.documentElement.dataset.theme;
  if (t) return t === "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/**
 * The store-applied editor theme (#2439) — `null` while no imported theme
 * is applied. The theme store is the single writer: `selectTheme` /
 * `previewTheme` / `restoreSelection` set it, `clearSelection` /
 * `endPreview` clear it. Kept module-level (not a pinia read) so the bridge
 * stays dependency-free for SqlEditor and the node-side tests.
 */
let activeEditorTheme: QueryaEditorTheme | null = null;

export function setEditorThemeSource(theme: QueryaEditorTheme | null): void {
  activeEditorTheme = theme;
}

/** The editor theme the SQL editor paints with right now: the applied
 * imported theme's folded tokens (#2439), else the dark/light preset pair. */
export function currentEditorTheme(): QueryaEditorTheme {
  return (
    activeEditorTheme ??
    (effectiveDark() ? queryaEditorDarkDefault : queryaEditorLightDefault)
  );
}

/** Builds the CM6 `HighlightStyle` for a `QueryaEditorTheme`'s syntax
 * groups. Unmapped tags (identifiers, punctuation, brackets) carry no class
 * and keep the editor foreground — the bare-foreground fallback of the
 * Flutter default config. */
export function buildEditorHighlightStyle(
  editor: QueryaEditorTheme,
): HighlightStyle {
  const hex = (c: Color) => formatVsCodeColor(c);
  return HighlightStyle.define([
    // `tags.comment` matches lineComment/blockComment: their tag sets carry
    // the parent comment tag (tagHighlighter walks `tag.set`).
    { tag: tags.comment, color: hex(editor.comment) },
    { tag: tags.keyword, color: hex(editor.keyword) },
    { tag: [tags.bool, tags.null], color: hex(editor.keyword) },
    // `tags.string` also covers QuotedIdentifier (special(string) derives
    // from string, same set-walk).
    { tag: tags.string, color: hex(editor.string) },
    { tag: tags.number, color: hex(editor.number) },
    { tag: tags.operator, color: hex(editor.operator) },
    { tag: tags.typeName, color: hex(editor.type) },
  ]);
}