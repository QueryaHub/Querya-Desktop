/**
 * Builds `syntax_highlight` theme JSON from VS Code `tokenColors` — 1:1 port
 * of `lib/core/theme/parser/token_colors_highlighter_config.dart` (#2383).
 * The default-config builder mirrors the Flutter editor highlighter's scope
 * groups; both end with a bare foreground fallback entry.
 */
import { formatVsCodeColor } from "./color";
import type { Color } from "./color";
import type { QueryaEditorTheme } from "./editorTheme";
import type { TokenColorRule } from "./vscodeThemeManifest";

interface HighlighterSettings {
  foreground?: string;
  background?: string;
  fontStyle?: string;
}

interface HighlighterEntry {
  readonly scope?: string | readonly string[];
  readonly settings: HighlighterSettings;
}

export function buildHighlighterConfigFromTokenColors(
  tokenColors: readonly TokenColorRule[],
  fallbackForeground: Color,
): string {
  const settings: HighlighterEntry[] = [];

  for (const rule of tokenColors) {
    const style: HighlighterSettings = {};
    if (rule.foreground != null) style.foreground = rule.foreground;
    if (rule.background != null) style.background = rule.background;
    if (rule.fontStyle != null) style.fontStyle = rule.fontStyle;
    if (Object.keys(style).length === 0) continue;

    settings.push({
      scope: rule.scopes.length === 1 ? rule.scopes[0] : [...rule.scopes],
      settings: style,
    });
  }

  settings.push({ settings: { foreground: formatVsCodeColor(fallbackForeground) } });

  return JSON.stringify({ settings });
}

export function buildDefaultEditorHighlighterConfig(
  editor: QueryaEditorTheme,
): string {
  return JSON.stringify({
    settings: [
      {
        scope: ["comment", "comment.line", "comment.block"],
        settings: { foreground: formatVsCodeColor(editor.comment) },
      },
      {
        scope: ["keyword", "keyword.control", "keyword.operator", "storage.type"],
        settings: { foreground: formatVsCodeColor(editor.keyword) },
      },
      {
        scope: [
          "string",
          "string.quoted",
          "string.quoted.single",
          "string.quoted.double",
        ],
        settings: { foreground: formatVsCodeColor(editor.string) },
      },
      {
        scope: ["constant.numeric", "constant.numeric.json", "number"],
        settings: { foreground: formatVsCodeColor(editor.number) },
      },
      {
        scope: [
          "support.type.property-name",
          "support.type.property-name.json",
        ],
        settings: { foreground: formatVsCodeColor(editor.type) },
      },
      {
        scope: ["constant.language", "constant.language.json"],
        settings: { foreground: formatVsCodeColor(editor.keyword) },
      },
      {
        scope: ["entity.name.function", "support.function"],
        settings: { foreground: formatVsCodeColor(editor.function) },
      },
      {
        scope: ["entity.name.type", "support.type"],
        settings: { foreground: formatVsCodeColor(editor.type) },
      },
      {
        scope: ["constant.language", "variable.language"],
        settings: { foreground: formatVsCodeColor(editor.keyword) },
      },
      { settings: { foreground: formatVsCodeColor(editor.foreground) } },
    ],
  });
}

