/**
 * Port of `test/core/theme/parser/token_colors_codec_test.dart` (#2383), plus
 * the never-throws guarantee for malformed storage.
 */
import { describe, expect, it } from "vitest";

import {
  tokenColorRulesFromJson,
  tokenColorRulesToJson,
} from "./tokenColorsCodec";
import type { TokenColorRule } from "./vscodeThemeManifest";

describe("tokenColorsCodec", () => {
  it("tokenColorRulesToJson round-trips rules", () => {
    const rules: TokenColorRule[] = [
      {
        scopes: ["comment", "comment.line"],
        foreground: "#6272a4",
        background: null,
        fontStyle: "italic",
      },
      { scopes: ["keyword"], foreground: "#ff79c6", background: null, fontStyle: null },
    ];

    const json = tokenColorRulesToJson(rules);
    const restored = tokenColorRulesFromJson(json);

    expect(restored).toHaveLength(2);
    expect(restored[0].scopes).toEqual(["comment", "comment.line"]);
    expect(restored[0].foreground).toBe("#6272a4");
    expect(restored[0].fontStyle).toBe("italic");
    expect(restored[1].scopes).toEqual(["keyword"]);
  });

  it("a single scope round-trips as a bare string", () => {
    const rules: TokenColorRule[] = [
      { scopes: ["comment"], foreground: "#111111", background: null, fontStyle: null },
    ];
    const decoded = JSON.parse(tokenColorRulesToJson(rules));
    expect(Array.isArray(decoded)).toBe(true);
    expect(decoded[0].scope).toBe("comment");
  });

  it("malformed input never throws", () => {
    expect(tokenColorRulesFromJson("not json")).toEqual([]);
    expect(tokenColorRulesFromJson('{"a": 1}')).toEqual([]);
    expect(tokenColorRulesFromJson("[1, 2, null, {\"scope\": \"a\"}]")).toEqual([
      { scopes: ["a"], foreground: null, background: null, fontStyle: null },
    ]);
  });
});