/**
 * Parsed VS Code theme manifest (subset used by Querya) — 1:1 port of
 * `lib/core/theme/parser/vscode_theme_manifest.dart` (#2383). JSONC is
 * stripped before decode even for `.json` files. Malformed entries are skipped
 * per entry: a `tokenColors` item without scopes is dropped, a bad JSON root
 * throws `VsCodeThemeParseException` (the scan layer catches per file).
 */
import { stripJsonc } from "./jsonc";
import { themeTypeIsDark } from "./themeType";

/** One `tokenColors` entry from a VS Code theme file. */
export interface TokenColorRule {
  readonly scopes: readonly string[];
  readonly foreground: string | null;
  readonly background: string | null;
  readonly fontStyle: string | null;
}

/**
 * Parses one `tokenColors` entry, or null when it carries no usable scopes
 * (a scope-less entry is skipped, the rest of the list survives).
 */
export function tryParseTokenColorRule(json: unknown): TokenColorRule | null {
  if (!isJsonObject(json)) return null;

  const scopes: string[] = [];
  const scopeRaw = json["scope"];
  if (typeof scopeRaw === "string") {
    if (scopeRaw.length > 0) scopes.push(scopeRaw);
  } else if (Array.isArray(scopeRaw)) {
    for (const s of scopeRaw) {
      const t = s == null ? null : String(s);
      if (t != null && t.length > 0) scopes.push(t);
    }
  }
  if (scopes.length === 0) return null;

  const settings = json["settings"];
  if (!isJsonObject(settings)) {
    return { scopes, foreground: null, background: null, fontStyle: null };
  }

  return {
    scopes,
    foreground: toStringOrNull(settings["foreground"]),
    background: toStringOrNull(settings["background"]),
    fontStyle: toStringOrNull(settings["fontStyle"]),
  };
}

export class VsCodeThemeParseException extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VsCodeThemeParseException";
  }

  override toString(): string {
    return `VsCodeThemeParseException: ${this.message}`;
  }
}

export interface VsCodeThemeManifestInit {
  readonly name?: string | null;
  readonly type?: string | null;
  readonly colors?: Readonly<Record<string, string>>;
  readonly tokenColors?: readonly TokenColorRule[];
}

export class VsCodeThemeManifest {
  readonly name: string | null;

  /** `dark` or `light` when present. */
  readonly type: string | null;

  readonly colors: Readonly<Record<string, string>>;

  readonly tokenColors: readonly TokenColorRule[];

  constructor(init: VsCodeThemeManifestInit = {}) {
    this.name = init.name ?? null;
    this.type = init.type ?? null;
    this.colors = Object.freeze({ ...(init.colors ?? {}) });
    this.tokenColors = Object.freeze([...(init.tokenColors ?? [])]);
  }

  /**
   * Canonical brightness rule (#2388): dark unless the type is exactly
   * `light` — a VS Code theme without `type` is dark too, so both formats
   * follow the same rule (docs/theme-custom-json.md).
   */
  get isDark(): boolean {
    return themeTypeIsDark(this.type);
  }

  get isLight(): boolean {
    return !this.isDark;
  }

  static fromJsonString(source: string): VsCodeThemeManifest {
    const cleaned = stripJsonc(source);
    let decoded: unknown;
    try {
      decoded = JSON.parse(cleaned);
    } catch (e) {
      throw new VsCodeThemeParseException(
        `Invalid JSON after JSONC strip: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (!isJsonObject(decoded)) {
      throw new VsCodeThemeParseException("Theme root must be a JSON object");
    }
    return VsCodeThemeManifest.fromJson(decoded);
  }

  static fromJson(json: Record<string, unknown>): VsCodeThemeManifest {
    const colors: Record<string, string> = {};
    const colorsRaw = json["colors"];
    if (isJsonObject(colorsRaw)) {
      for (const [k, v] of Object.entries(colorsRaw)) {
        const s = v == null ? null : String(v);
        if (k.length > 0 && s != null && s.length > 0) {
          colors[k] = s;
        }
      }
    }

    const rules: TokenColorRule[] = [];
    const tokenColorsRaw = json["tokenColors"];
    if (Array.isArray(tokenColorsRaw)) {
      for (const item of tokenColorsRaw) {
        if (isJsonObject(item)) {
          const rule = tryParseTokenColorRule(item);
          if (rule != null) rules.push(rule);
        }
      }
    }

    return new VsCodeThemeManifest({
      name: toStringOrNull(json["name"]),
      type: toStringOrNull(json["type"]),
      colors,
      tokenColors: rules,
    });
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value != null && !Array.isArray(value)
  );
}

function toStringOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}