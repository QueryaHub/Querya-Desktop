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
  // #2704 m6: the MANIFEST convention (queryaThemeManifest.ts) — a rule
  // with no styling at all omits `settings` instead of writing `"settings":
  // {}`. The codec used to always emit settings, so a persisted rule could
  // not round-trip the "no styles" shape the manifest writes.
  const list = rules.map((r) => {
    const settings: Record<string, unknown> = {};
    if (r.foreground != null) settings["foreground"] = r.foreground;
    if (r.background != null) settings["background"] = r.background;
    if (r.fontStyle != null) settings["fontStyle"] = r.fontStyle;
    return {
      scope: r.scopes.length === 1 ? r.scopes[0] : [...r.scopes],
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
    };
  });
  return JSON.stringify(list);
}