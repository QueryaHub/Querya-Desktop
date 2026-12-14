/**
 * Port of `test/core/theme/parser/apply_token_colors_to_editor_test.dart`
 * (#2383) — the scope fold onto the editor token groups.
 */
import { describe, expect, it } from "vitest";

import { applyTokenColorsToEditor } from "./applyTokenColorsToEditor";
import { queryaThemeDarkDefault } from "./queryaTheme";
import type { TokenColorRule } from "./vscodeThemeManifest";

const rule = (
  scopes: string[],
  foreground: string | null,
): TokenColorRule => ({ scopes, foreground, background: null, fontStyle: null });

describe("applyTokenColorsToEditor", () => {
  it("maps comment and keyword scopes", () => {
    const rules: TokenColorRule[] = [
      rule(["comment"], "#111111"),
      rule(["keyword"], "#222222"),
      rule(["string"], "#333333"),
    ];

    const base = queryaThemeDarkDefault.editor;
    const next = applyTokenColorsToEditor(base, rules);

    expect(next.comment).toBe(0xff111111);
    expect(next.keyword).toBe(0xff222222);
    expect(next.string).toBe(0xff333333);
    expect(next.foreground).toBe(base.foreground);
  });

  it("empty rules returns the unchanged editor theme", () => {
    const base = queryaThemeDarkDefault.editor;
    expect(applyTokenColorsToEditor(base, [])).toBe(base);
  });

  it("the longest-prefix resolver drives each group", () => {
    const rules: TokenColorRule[] = [
      rule(["comment"], "#6272a4"),
      rule(["comment.line.sql"], "#ff5555"),
      rule(["keyword", "storage.type"], "#ff79c6"),
      rule(["constant.numeric", "number"], "#bd93f9"),
      rule(["entity.name.function", "support.function"], "#50fa7b"),
      rule([
        "entity.name.type",
        "support.type",
        "support.type.property-name",
      ], "#8be9fd"),
    ];

    const next = applyTokenColorsToEditor(queryaThemeDarkDefault.editor, rules);

    expect(next.comment).toBe(0xff6272a4);
    expect(next.keyword).toBe(0xffff79c6);
    expect(next.number).toBe(0xffbd93f9);
    expect(next.function).toBe(0xff50fa7b);
    expect(next.type).toBe(0xff8be9fd);
    // A group whose scopes never match resolves to the default style — the
    // editor foreground — exactly like the Dart fold (`colorFor` never yields
    // null, so the preset `??` fallback only fires on the empty-rules path).
    expect(next.string).toBe(queryaThemeDarkDefault.editor.foreground);
  });

  it("an unmatched group resolves to the foreground default", () => {
    // The Dart resolver yields the default style (foreground color) for an
    // unmatched scope, so the fold paints it with the foreground — same here.
    const rules: TokenColorRule[] = [rule(["comment"], "#111111")];
    const base = queryaThemeDarkDefault.editor;
    const next = applyTokenColorsToEditor(base, rules);
    expect(next.comment).toBe(0xff111111);
    expect(next.keyword).toBe(base.foreground);
    expect(next.string).toBe(base.foreground);
  });
});