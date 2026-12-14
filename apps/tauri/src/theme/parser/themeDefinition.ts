/**
 * Theme scan metadata — lean port of the registry's definition half
 * (`lib/core/theme/theme_definition.dart` + `ThemeMetadata` + the definition
 * branch of `theme_registry_service.dart`, #2383). A scan never throws: a
 * broken file yields null and the caller skips that entry. `isDark` is the
 * canonical hc brightness rule (#2388, `themeTypeIsDark`), so the registry's
 * `isDark` and the loaded theme's `brightness` never disagree.
 */
import { queryaThemeSchemaV1 } from "./queryaThemeManifest";
import { stripJsonc } from "./jsonc";
import { themeTypeIsDark } from "./themeType";

export type ThemeFormat = "queryaCustom" | "vscode";

/** Marketplace-oriented metadata carried on a scanned definition. */
export interface ThemeMetadata {
  readonly description: string | null;
  readonly author: string | null;
  readonly version: string | null;
  readonly homepage: string | null;
  readonly license: string | null;
  /** Relative asset path or HTTPS URL string (not fetched by the registry). */
  readonly preview: string | null;
  readonly tags: readonly string[];
}

export interface ScannedThemeDefinition {
  readonly id: string;
  readonly name: string;
  readonly format: ThemeFormat;
  /** Canonical brightness rule (#2388): dark unless type is exactly `light`. */
  readonly isDark: boolean;
  readonly contentHash: string;
  readonly metadata: ThemeMetadata | null;
}

/** Custom theme types accepted at scan time (#2388 vocabulary). */
const CUSTOM_THEME_TYPES: ReadonlySet<string> = new Set([
  "dark",
  "light",
  "hc",
  "hclight",
]);

/**
 * Scans one theme file's raw content into a definition, or null when the
 * entry is broken (invalid JSON, non-object root, missing required custom
 * fields, unknown custom type). `fileName` (with extension) backs the VS Code
 * name fallback; `extensionId` overrides the id when known.
 */
export function scanThemeFile(
  raw: string,
  options: { fileName?: string; extensionId?: string } = {},
): ScannedThemeDefinition | null {
  const root = decodeThemeRoot(raw);
  if (root === null) return null;

  const contentHash = contentHashOf(raw);
  const schema = toStringOrNull(root["schema"]);
  if (schema === queryaThemeSchemaV1) {
    return customDefinition(root, contentHash, options.extensionId);
  }
  return vscodeDefinition(root, contentHash, options);
}

function customDefinition(
  root: Record<string, unknown>,
  contentHash: string,
  extensionId?: string,
): ScannedThemeDefinition | null {
  const id = extensionId ?? toStringOrNull(root["id"])?.trim();
  const name = toStringOrNull(root["name"])?.trim();
  const type = toStringOrNull(root["type"])?.trim().toLowerCase();

  if (id == null || id.length === 0 || name == null || name.length === 0) {
    return null; // 'Missing required custom theme fields'
  }
  if (type == null || !CUSTOM_THEME_TYPES.has(type)) {
    return null; // 'Invalid custom theme type "$type"'
  }

  return {
    id,
    name,
    format: "queryaCustom",
    isDark: themeTypeIsDark(type),
    contentHash,
    metadata: themeMetadataFromQueryaJson(root),
  };
}

function vscodeDefinition(
  root: Record<string, unknown>,
  contentHash: string,
  options: { fileName?: string; extensionId?: string },
): ScannedThemeDefinition {
  const rawName = toStringOrNull(root["name"])?.trim();
  const fileBaseName =
    options.fileName != null ? fileBaseNameOf(options.fileName) : "theme";
  const name =
    rawName != null && rawName.length > 0 ? rawName : fileBaseName;
  const type = toStringOrNull(root["type"])?.trim().toLowerCase();

  return {
    id: options.extensionId ?? fileBaseName,
    name,
    format: "vscode",
    isDark: themeTypeIsDark(type),
    contentHash,
    metadata: null,
  };
}

/** Marketplace metadata from a `querya.theme.v1` JSON root, or null. */
export function themeMetadataFromQueryaJson(
  json: Record<string, unknown>,
): ThemeMetadata | null {
  const description = optionalString(json["description"]);
  const author = optionalString(json["author"]);
  const version = optionalString(json["version"]);
  const homepage = optionalString(json["homepage"]);
  const license = optionalString(json["license"]);
  const preview = optionalString(json["preview"]);
  const tags = parseTags(json["tags"]);

  if (
    description == null &&
    author == null &&
    version == null &&
    homepage == null &&
    license == null &&
    preview == null &&
    tags.length === 0
  ) {
    return null;
  }

  return Object.freeze({ description, author, version, homepage, license, preview, tags });
}

/** Subtitle for theme picker rows: author, else comma-separated tags. */
export function metadataPickerSubtitle(metadata: ThemeMetadata): string | null {
  const authorLabel = metadata.author?.trim();
  if (authorLabel != null && authorLabel.length > 0) return authorLabel;
  if (metadata.tags.length === 0) return null;
  return metadata.tags.join(", ");
}

/**
 * FNV-1a 32-bit hash of the UTF-8 content, lowercase hex padded to 8 —
 * the same `stableCacheKey` ingredient as the Flutter registry.
 */
export function contentHashOf(content: string): string {
  const bytes = new TextEncoder().encode(content);
  let hash = 0x811c9dc5;
  for (const b of bytes) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** JSONC strip + decode; the root must be a JSON object, else null. */
function decodeThemeRoot(raw: string): Record<string, unknown> | null {
  try {
    const decoded: unknown = JSON.parse(stripJsonc(raw));
    if (
      typeof decoded === "object" &&
      decoded != null &&
      !Array.isArray(decoded)
    ) {
      return decoded as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function fileBaseNameOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function toStringOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}

function optionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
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