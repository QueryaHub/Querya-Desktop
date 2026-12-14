/**
 * Port of `test/core/theme/parser/token_style_resolver_test.dart` (#2383).
 */
import { describe, expect, it } from "vitest";

import { TokenStyleResolver } from "./tokenStyleResolver";
import type { TokenColorRule } from "./vscodeThemeManifest";

const white = {
  color: 0xffffffff,
  italic: false,
  bold: false,
  underline: false,
};

describe("TokenStyleResolver", () => {
  it("resolves the longest matching scope prefix", () => {
    const rules: TokenColorRule[] = [
      { scopes: ["comment"], foreground: "#111111", background: null, fontStyle: null },
      { scopes: ["keyword"], foreground: "#222222", background: null, fontStyle: null },
    ];
    const resolver = new TokenStyleResolver({ rules, defaultStyle: white });

    expect(resolver.resolve("comment.line.sql").color).toBe(0xff111111);
    expect(resolver.resolve("keyword.control").color).toBe(0xff222222);
    expect(resolver.resolve("unknown.scope").color).toBe(0xffffffff);
  });

  it("caches repeated scope lookups", () => {
    const rules: TokenColorRule[] = [
      { scopes: ["string"], foreground: "#ABCDEF", background: null, fontStyle: null },
    ];
    const resolver = new TokenStyleResolver({
      rules,
      defaultStyle: { ...white, color: 0xff000000 },
    });
    const a = resolver.resolve("string.quoted.double");
    const b = resolver.resolve("string.quoted.double");
    expect(a).toBe(b);
  });

  it("walks prefixes by dot, including empty segments (#1530)", () => {
    const rules: TokenColorRule[] = [
      { scopes: ["a"], foreground: "#010101", background: null, fontStyle: null },
      { scopes: ["a.b"], foreground: "#020202", background: null, fontStyle: null },
      { scopes: ["a."], foreground: "#030303", background: null, fontStyle: null },
      { scopes: [""], foreground: "#040404", background: null, fontStyle: null },
      { scopes: ["x.y.z"], foreground: "#050505", background: null, fontStyle: null },
    ];
    const resolver = new TokenStyleResolver({ rules, defaultStyle: white });

    // The longest prefix wins.
    expect(resolver.resolve("a.b.c.d").color).toBe(0xff020202);
    expect(resolver.resolve("a.c.d").color).toBe(0xff010101);
    expect(resolver.resolve("x.y.z.w").color).toBe(0xff050505);
    // `a..b` -> `a.` -> `a`: the empty segment is a prefix of its own.
    expect(resolver.resolve("a..b").color).toBe(0xff030303);
    // The leading dot gives the empty prefix; a bare empty scope is it too.
    expect(resolver.resolve(".q").color).toBe(0xff040404);
    expect(resolver.resolve("").color).toBe(0xff040404);
    // Nothing matches: the default style.
    expect(resolver.resolve("zzz.top").color).toBe(0xffffffff);
  });

  it("an unparseable rule foreground keeps the default color", () => {
    const rules: TokenColorRule[] = [
      { scopes: ["comment"], foreground: "nope", background: null, fontStyle: null },
    ];
    const resolver = new TokenStyleResolver({ rules, defaultStyle: white });
    expect(resolver.resolve("comment").color).toBe(0xffffffff);
  });

  it("fontStyle flags map onto the style, defaults kept when unset", () => {
    const rules: TokenColorRule[] = [
      {
        scopes: ["keyword"],
        foreground: null,
        background: null,
        fontStyle: "bold italic underline",
      },
      {
        scopes: ["storage.type"],
        foreground: null,
        background: null,
        fontStyle: "bold",
      },
    ];
    const resolver = new TokenStyleResolver({ rules, defaultStyle: white });

    const both = resolver.resolve("keyword.control");
    expect(both.italic).toBe(true);
    expect(both.bold).toBe(true);
    expect(both.underline).toBe(true);

    const boldOnly = resolver.resolve("storage.type");
    expect(boldOnly.bold).toBe(true);
    expect(boldOnly.italic).toBe(false);
    expect(boldOnly.underline).toBe(false);
  });
});