/**
 * Port of `test/core/theme/parser/vscode_colors_merge_test.dart` (#2383).
 */
import { describe, expect, it } from "vitest";

import { mergeVsCodeColorLayers } from "./vscodeColorsMerge";

describe("mergeVsCodeColorLayers", () => {
  it("empty layers yields empty map", () => {
    expect(mergeVsCodeColorLayers([])).toEqual({});
  });

  it("later layers override earlier keys", () => {
    const merged = mergeVsCodeColorLayers([
      { "editor.background": "#111111", "sideBar.background": "#222222" },
      { "editor.background": "#333333", "panel.background": "#444444" },
      { "sideBar.background": "#ff0000" },
    ]);
    expect(merged["editor.background"]).toBe("#333333");
    expect(merged["panel.background"]).toBe("#444444");
    expect(merged["sideBar.background"]).toBe("#ff0000");
  });

  it("result is frozen (the TS shape of Map.unmodifiable)", () => {
    const merged = mergeVsCodeColorLayers([{ a: "#111111" }]);
    expect(() => {
      (merged as Record<string, string>)["b"] = "#222222";
    }).toThrow(TypeError);
  });
});