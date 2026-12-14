/**
 * JSON persistence for `TokenColorRule` lists (theme import storage) — 1:1
 * port of `lib/core/theme/parser/token_colors_codec.dart` (#2383). Malformed
 * input never throws: a non-list root decodes to an empty list.
 */
import { tryParseTokenColorRule } from "./vscodeThemeManifest";
import type { TokenColorRule } from "./vscodeThemeManifest";

export function tokenColorRulesFromJson(
  source: string,
): readonly TokenColorRule[] {
  let decoded: unknown;
  try {
    decoded = JSON.parse(source);
  } catch {
    return [];
  }
  if (!Array.isArray(decoded)) return [];
  const rules: TokenColorRule[] = [];
  for (const item of decoded) {
    const rule = tryParseTokenColorRule(item);
    if (rule != null) rules.push(rule);
  }
  return rules;
}

export function tokenColorRulesToJson(
  rules: readonly TokenColorRule[],
): string {
  const list = rules.map((r) => ({
    scope: r.scopes.length === 1 ? r.scopes[0] : [...r.scopes],
    settings: {
      ...(r.foreground != null && { foreground: r.foreground }),
      ...(r.background != null && { background: r.background }),
      ...(r.fontStyle != null && { fontStyle: r.fontStyle }),
    },
  }));
  return JSON.stringify(list);
}