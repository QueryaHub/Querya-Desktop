/**
 * Maps common TextMate scopes from `rules` onto `QueryaEditorTheme` fields —
 * 1:1 port of `lib/core/theme/parser/apply_token_colors_to_editor.dart`
 * (#2383). The scope fold: each editor token group lists the TextMate scopes
 * that feed it, and the first scope the resolver yields a color for wins;
 * a group with no match keeps the preset value. The default style is the
 * editor foreground, so an unmatched scope falls back to foreground color
 * exactly as the Flutter resolver does.
 */
import { editorCopyWith } from "./editorTheme";
import type { QueryaEditorTheme } from "./editorTheme";
import { TokenStyleResolver } from "./tokenStyleResolver";
import type { TokenColorRule } from "./vscodeThemeManifest";

export function applyTokenColorsToEditor(
  editor: QueryaEditorTheme,
  rules: readonly TokenColorRule[],
): QueryaEditorTheme {
  if (rules.length === 0) return editor;

  const resolver = new TokenStyleResolver({
    rules,
    defaultStyle: {
      color: editor.foreground,
      italic: false,
      bold: false,
      underline: false,
    },
  });

  const colorFor = (scopes: readonly string[]): number | null => {
    for (const scope of scopes) {
      const c = resolver.resolve(scope).color;
      if (c != null) return c;
    }
    return null;
  };

  const comment = colorFor(["comment", "comment.line", "comment.block"]);
  const keyword = colorFor([
    "keyword",
    "keyword.control",
    "keyword.operator",
    "storage.type",
  ]);
  const string = colorFor([
    "string",
    "string.quoted",
    "string.quoted.double",
    "string.quoted.single",
  ]);
  const number = colorFor([
    "constant.numeric",
    "constant.numeric.json",
    "number",
  ]);
  const functionColor = colorFor([
    "entity.name.function",
    "support.function",
  ]);
  const type = colorFor([
    "entity.name.type",
    "support.type",
    "support.type.property-name",
    "support.type.property-name.json",
  ]);

  return editorCopyWith(editor, {
    ...(comment != null && { comment }),
    ...(keyword != null && { keyword }),
    ...(string != null && { string }),
    ...(number != null && { number }),
    ...(functionColor != null && { function: functionColor }),
    ...(type != null && { type }),
  });
}