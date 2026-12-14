/**
 * Resolves TextMate scopes to a token text style using VS Code `tokenColors`
 * rules — 1:1 port of `lib/core/theme/parser/token_style_resolver.dart`
 * (#2383). Walks scope prefixes from most specific to least (`a.b.c` → `a.b`
 * → `a`, cut at the last dot, #1530) with a per-scope cache.
 *
 * The TS shape of Flutter `TextStyle` is {@link TokenTextStyle}: the parser
 * slice only needs the color plus the three style flags the rules can set;
 * weight/slant/decoration are booleans rather than nullable enums.
 */
import { parseVsCodeColor } from "./color";
import type { Color } from "./color";
import type { TokenColorRule } from "./vscodeThemeManifest";

export interface TokenTextStyle {
  readonly color: Color;
  readonly italic: boolean;
  readonly bold: boolean;
  readonly underline: boolean;
}

export class TokenStyleResolver {
  private readonly rules: readonly TokenColorRule[];
  private readonly defaultStyle: TokenTextStyle;
  private readonly cache = new Map<string, TokenTextStyle>();

  constructor(options: {
    rules: readonly TokenColorRule[];
    defaultStyle: TokenTextStyle;
  }) {
    this.rules = options.rules;
    this.defaultStyle = options.defaultStyle;
  }

  /** Longest-prefix match for `scope` with per-scope cache. */
  resolve(scope: string): TokenTextStyle {
    const cached = this.cache.get(scope);
    if (cached !== undefined) return cached;
    const resolved = this.resolveUncached(scope);
    this.cache.set(scope, resolved);
    return resolved;
  }

  private resolveUncached(scope: string): TokenTextStyle {
    // `a.b.c` -> `a.b` -> `a`: cut at the last dot instead of splitting into
    // a list and joining sublists (#1530).
    let prefix = scope;
    for (;;) {
      for (const rule of this.rules) {
        if (rule.scopes.includes(prefix)) {
          return this.styleFromRule(rule);
        }
      }
      const dot = prefix.lastIndexOf(".");
      if (dot < 0) return this.defaultStyle;
      prefix = prefix.slice(0, dot);
    }
  }

  private styleFromRule(rule: TokenColorRule): TokenTextStyle {
    let color: Color | null = null;
    if (rule.foreground != null) {
      try {
        color = parseVsCodeColor(rule.foreground);
      } catch {
        color = null;
      }
    }

    let italic: boolean | null = null;
    let bold: boolean | null = null;
    let underline: boolean | null = null;
    const fs = rule.fontStyle?.toLowerCase();
    if (fs != null) {
      if (fs.includes("italic")) italic = true;
      if (fs.includes("bold")) bold = true;
      if (fs.includes("underline")) underline = true;
    }

    const d = this.defaultStyle;
    return {
      color: color ?? d.color,
      italic: italic ?? d.italic,
      bold: bold ?? d.bold,
      underline: underline ?? d.underline,
    };
  }
}