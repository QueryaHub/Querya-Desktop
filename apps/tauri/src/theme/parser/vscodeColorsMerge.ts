/**
 * Deep-merge VS Code `colors` maps (later layers override earlier keys) — 1:1
 * port of `lib/core/theme/parser/vscode_colors_merge.dart` (#2383). Typical
 * pipeline: `defaultColors` → `importedColors` → `userOverrides`. The result
 * is frozen, the TS shape of Dart's `Map.unmodifiable`.
 */
export function mergeVsCodeColorLayers(
  layers: Iterable<Readonly<Record<string, string>>>,
): Readonly<Record<string, string>> {
  const merged: Record<string, string> = {};
  for (const layer of layers) {
    Object.assign(merged, layer);
  }
  return Object.freeze(merged);
}