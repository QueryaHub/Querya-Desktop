/**
 * Port of `test/core/theme/parser/querya_editor_theme_from_manifest_test.dart`
 * (#2383).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { parseQueryaThemeColor } from "./color";
import { editorThemeFromQueryaColors } from "./queryaEditorThemeFromManifest";
import { queryaThemeDarkDefault } from "./queryaTheme";
import { QueryaThemeManifest } from "./queryaThemeManifest";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("editorThemeFromQueryaColors", () => {
  it("the full fixture maps custom editor values", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_dark.json"),
    );
    const editor = editorThemeFromQueryaColors({
      colors: manifest.editorColors,
      fallback: queryaThemeDarkDefault.editor,
    });

    expect(editor.background).toBe(parseQueryaThemeColor("#0F1117"));
    expect(editor.foreground).toBe(parseQueryaThemeColor("#E2E8F0"));
    expect(editor.selection).toBe(parseQueryaThemeColor("#264F78"));
    expect(editor.lineNumber).toBe(parseQueryaThemeColor("#64748B"));
    expect(editor.widgetBorder).toBe(parseQueryaThemeColor("#38BDF866"));
    expect(editor.keyword).toBe(parseQueryaThemeColor("#569CD6"));
  });

  it("the minimal fixture falls back for missing editor fields", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_minimal.json"),
    );
    const fallback = queryaThemeDarkDefault.editor;
    const editor = editorThemeFromQueryaColors({
      colors: manifest.editorColors,
      fallback,
    });

    expect(editor.background).toBe(parseQueryaThemeColor("#010203"));
    expect(editor.foreground).toBe(fallback.foreground);
    expect(editor.selection).toBe(fallback.selection);
    expect(editor.comment).toBe(fallback.comment);
    expect(editor.widgetBorder).toBe(fallback.widgetBorder);
  });

  it("an invalid optional color uses the fallback value", () => {
    const fallback = queryaThemeDarkDefault.editor;
    const editor = editorThemeFromQueryaColors({
      colors: {
        background: "#0F1117",
        selection: "bad-color",
        keyword: "ZZZZZZ",
      },
      fallback,
    });

    expect(editor.background).toBe(parseQueryaThemeColor("#0F1117"));
    expect(editor.selection).toBe(fallback.selection);
    expect(editor.keyword).toBe(fallback.keyword);
  });

  it("only keys that neither parser reads are reported", () => {
    const unknown: string[] = [];
    editorThemeFromQueryaColors({
      colors: {
        background: "#000000",
        canvas: "#111111",
        sidebarBackground: "#222222",
        accent: "#333333",
        nonsense: "#444444",
      },
      fallback: queryaThemeDarkDefault.editor,
      onUnknownColorKey: (key) => unknown.push(key),
    });

    expect(unknown).toEqual(["nonsense"]);
  });
});