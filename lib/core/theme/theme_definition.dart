import 'theme_metadata.dart';

/// Canonical hc brightness rule (#2388), the single source of truth shared
/// by every registry scan site: a theme is dark unless its type is exactly
/// `light` (case-insensitive, surrounding whitespace ignored). `dark`, `hc`
/// and `hcLight` all map to dark — a missing type (VS Code themes without
/// `type`) also maps to dark, matching the builder fallback.
///
/// The builders honour the same rule from the other side:
/// `QueryaThemeManifest.isDark` is `type != light`, and the VS Code import
/// falls back to the dark preset for every non-`light` type. The Tauri
/// client port must reproduce it (docs/theme-custom-json.md).
bool themeTypeIsDark(String? type) => type?.trim().toLowerCase() != 'light';

enum ThemeSource { builtin, imported, filesystem, legacyImported }

enum ThemeFormat { queryaCustom, vscode }

/// Lightweight theme metadata for registry lists and load results.
class ThemeDefinition {
  const ThemeDefinition({
    required this.id,
    required this.name,
    required this.source,
    required this.format,
    required this.isDark,
    this.path,
    this.lastModified,
    this.contentHash,
    this.metadata,
  });

  final String id;
  final String name;
  final ThemeSource source;
  final ThemeFormat format;

  /// Whether the theme renders dark, computed by the canonical hc brightness
  /// rule [themeTypeIsDark] at scan time — only a literal `light` type is
  /// light; `dark`, `hc`, `hcLight` and a missing type are dark (#2388).
  final bool isDark;
  final String? path;
  final DateTime? lastModified;
  final String? contentHash;
  final ThemeMetadata? metadata;

  bool get isFileBacked =>
      source == ThemeSource.filesystem ||
      source == ThemeSource.imported ||
      source == ThemeSource.legacyImported;

  String get stableCacheKey =>
      '${source.name}:$id:${contentHash ?? path ?? name}';

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is ThemeDefinition &&
          id == other.id &&
          name == other.name &&
          source == other.source &&
          format == other.format &&
          isDark == other.isDark &&
          path == other.path &&
          lastModified == other.lastModified &&
          contentHash == other.contentHash &&
          metadata == other.metadata;

  @override
  int get hashCode => Object.hash(
    id,
    name,
    source,
    format,
    isDark,
    path,
    lastModified,
    contentHash,
    metadata,
  );
}
