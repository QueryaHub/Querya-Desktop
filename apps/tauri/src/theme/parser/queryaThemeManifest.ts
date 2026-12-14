/**
 * Parsed Querya custom theme manifest (`querya.theme.v1`) — 1:1 port of
 * `lib/core/theme/parser/querya_theme_manifest.dart` (#2383), including the
 * #2388 hc variants: `hc` and `hcLight` parse and stay dark under the
 * canonical brightness rule — only the literal `light` type selects the light
 * side. JSONC is stripped before decode.
 */
import { stripJsonc } from "./jsonc";
import { tryParseTokenColorRule } from "./vscodeThemeManifest";
import type { TokenColorRule } from "./vscodeThemeManifest";

export const queryaThemeSchemaV1 = "querya.theme.v1";

export type QueryaThemeType = "dark" | "light" | "hc" | "hcLight";

export class QueryaThemeManifestParseException extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueryaThemeManifestParseException";
  }

  override toString(): string {
    return `QueryaThemeManifestParseException: ${this.message}`;
  }
}

export interface QueryaThemeManifestInit {
  readonly schema?: string;
  readonly id?: string;
  readonly name?: string;
  readonly type?: QueryaThemeType;
  readonly shadcnColors?: Readonly<Record<string, string>>;
  readonly editorColors?: Readonly<Record<string, string>>;
  readonly tokenColors?: readonly TokenColorRule[];
  readonly description?: string | null;
  readonly author?: string | null;
  readonly version?: string | null;
  readonly homepage?: string | null;
  readonly license?: string | null;
  readonly preview?: string | null;
  readonly tags?: readonly string[];
}

export class QueryaThemeManifest {
  readonly schema: string;
  readonly id: string;
  readonly name: string;
  readonly type: QueryaThemeType;
  readonly shadcnColors: Readonly<Record<string, string>>;
  readonly editorColors: Readonly<Record<string, string>>;
  readonly tokenColors: readonly TokenColorRule[];
  readonly description: string | null;
  readonly author: string | null;
  readonly version: string | null;
  readonly homepage: string | null;
  readonly license: string | null;
  /** Relative asset path or HTTPS URL string (not fetched by the registry). */
  readonly preview: string | null;
  readonly tags: readonly string[];

  constructor(init: QueryaThemeManifestInit) {
    this.schema = init.schema ?? queryaThemeSchemaV1;
    this.id = init.id ?? "";
    this.name = init.name ?? "";
    this.type = init.type ?? "dark";
    this.shadcnColors = Object.freeze({ ...(init.shadcnColors ?? {}) });
    this.editorColors = Object.freeze({ ...(init.editorColors ?? {}) });
    this.tokenColors = Object.freeze([...(init.tokenColors ?? [])]);
    this.description = init.description ?? null;
    this.author = init.author ?? null;
    this.version = init.version ?? null;
    this.homepage = init.homepage ?? null;
    this.license = init.license ?? null;
    this.preview = init.preview ?? null;
    this.tags = Object.freeze([...(init.tags ?? [])]);
  }

  /**
   * Canonical brightness rule (#2388): dark unless the type is the literal
   * `light` — `hc` and `hcLight` are dark. Mirrors `themeTypeIsDark` used by
   * the registry scan.
   */
  get isDark(): boolean {
    return this.type !== "light";
  }

  get isLight(): boolean {
    return this.type === "light";
  }

  toJson(): Record<string, unknown> {
    const json: Record<string, unknown> = {
      schema: this.schema,
      id: this.id,
      name: this.name,
      type: this.type,
      shadcn_colors: { ...this.shadcnColors },
      editor_colors: { ...this.editorColors },
    };

    if (this.tokenColors.length > 0) {
      json["tokenColors"] = this.tokenColors.map(tokenColorRuleToJson);
    }

    if (this.description != null) json["description"] = this.description;
    if (this.author != null) json["author"] = this.author;
    if (this.version != null) json["version"] = this.version;
    if (this.homepage != null) json["homepage"] = this.homepage;
    if (this.license != null) json["license"] = this.license;
    if (this.preview != null) json["preview"] = this.preview;
    if (this.tags.length > 0) json["tags"] = [...this.tags];

    return json;
  }

  toJsonString(): string {
    return JSON.stringify(this.toJson(), null, 2);
  }

  static fromJsonString(source: string): QueryaThemeManifest {
    const cleaned = stripJsonc(source);
    let decoded: unknown;
    try {
      decoded = JSON.parse(cleaned);
    } catch (e) {
      throw new QueryaThemeManifestParseException(
        `Invalid JSON after JSONC strip: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (!isJsonObject(decoded)) {
      throw new QueryaThemeManifestParseException(
        "Theme root must be a JSON object",
      );
    }
    return QueryaThemeManifest.fromJson(decoded);
  }

  static fromJson(json: Record<string, unknown>): QueryaThemeManifest {
    const schema = requiredString(json, "schema");
    if (schema !== queryaThemeSchemaV1) {
      throw new QueryaThemeManifestParseException(
        `Unsupported schema "${schema}"; expected "${queryaThemeSchemaV1}"`,
      );
    }

    const id = requiredString(json, "id");
    const name = requiredString(json, "name");
    const type = parseType(requiredString(json, "type"));
    const shadcnColors = parseColorMap(json["shadcn_colors"], "shadcn_colors");
    const editorColors = parseColorMap(json["editor_colors"], "editor_colors");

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

    return new QueryaThemeManifest({
      schema,
      id,
      name,
      type,
      shadcnColors,
      editorColors,
      tokenColors: rules,
      description: optionalString(json["description"]),
      author: optionalString(json["author"]),
      version: optionalString(json["version"]),
      homepage: optionalString(json["homepage"]),
      license: optionalString(json["license"]),
      preview: optionalString(json["preview"]),
      tags: parseTags(json["tags"]),
    });
  }
}

function tokenColorRuleToJson(rule: TokenColorRule): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  if (rule.foreground != null) settings["foreground"] = rule.foreground;
  if (rule.background != null) settings["background"] = rule.background;
  if (rule.fontStyle != null) settings["fontStyle"] = rule.fontStyle;

  return {
    scope: rule.scopes.length === 1 ? rule.scopes[0] : [...rule.scopes],
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

function parseType(raw: string): QueryaThemeType {
  switch (raw.toLowerCase()) {
    case "dark":
      return "dark";
    case "light":
      return "light";
    case "hc":
      return "hc";
    case "hclight":
      return "hcLight";
    default:
      throw new QueryaThemeManifestParseException(
        `Invalid type "${raw}"; expected dark, light, hc or hcLight`,
      );
  }
}

function parseColorMap(
  raw: unknown,
  fieldName: string,
): Record<string, string> {
  if (raw == null) {
    throw new QueryaThemeManifestParseException(
      `Missing required field "${fieldName}"`,
    );
  }
  if (!isJsonObject(raw)) {
    throw new QueryaThemeManifestParseException(
      `"${fieldName}" must be a JSON object`,
    );
  }

  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const s = value == null ? null : String(value);
    if (key.length > 0 && s != null && s.length > 0) {
      colors[key] = s;
    }
  }
  return colors;
}

function parseTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];

  const tags: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length > 0) tags.push(trimmed);
  }
  return tags;
}

function requiredString(json: Record<string, unknown>, key: string): string {
  if (!Object.prototype.hasOwnProperty.call(json, key)) {
    throw new QueryaThemeManifestParseException(`Missing required field "${key}"`);
  }
  const value = json[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new QueryaThemeManifestParseException(`Invalid or empty "${key}"`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != null && !Array.isArray(value);
}