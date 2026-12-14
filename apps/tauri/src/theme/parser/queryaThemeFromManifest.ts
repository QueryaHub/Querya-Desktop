/**
 * Builds a `QueryaTheme` from a parsed Querya custom theme manifest — 1:1
 * port of `lib/core/theme/parser/querya_theme_from_manifest.dart` (#2383).
 * Brightness comes from the manifest type under the canonical rule (#2388):
 * only the literal `light` type is light; `hc` / `hcLight` / `dark` are dark.
 */
import { editorCopyWith } from "./editorTheme";
import { applyTokenColorsToEditor } from "./applyTokenColorsToEditor";
import { editorThemeFromQueryaColors } from "./queryaEditorThemeFromManifest";
import type { QueryaThemeManifest } from "./queryaThemeManifest";
import {
  queryaThemeCopyWith,
  type QueryaTheme,
} from "./queryaTheme";
import {
  queryaThemeDarkDefault,
  queryaThemeLightDefault,
} from "./queryaTheme";
import { uiColorsFromQueryaThemeColors } from "./queryaThemeColorScheme";
import { workbenchThemeFromQueryaColors } from "./queryaWorkbenchThemeFromManifest";

export function queryaThemeFromManifest(
  manifest: QueryaThemeManifest,
): QueryaTheme {
  const fallback = manifest.isLight
    ? queryaThemeLightDefault
    : queryaThemeDarkDefault;

  let editor = editorThemeFromQueryaColors({
    colors: manifest.editorColors,
    fallback: fallback.editor,
  });
  const workbench = workbenchThemeFromQueryaColors({
    colors: manifest.editorColors,
    fallback: fallback.workbench,
  });

  if (
    Object.prototype.hasOwnProperty.call(
      manifest.editorColors,
      "editorBackground",
    ) &&
    editor.background !== workbench.editorBackground
  ) {
    editor = editorCopyWith(editor, { background: workbench.editorBackground });
  }

  const tokenColors = manifest.tokenColors;
  if (tokenColors.length > 0) {
    editor = applyTokenColorsToEditor(editor, tokenColors);
  }

  const colors = uiColorsFromQueryaThemeColors({
    colors: manifest.shadcnColors,
    fallback,
  });

  return queryaThemeCopyWith(fallback, {
    workbench,
    editor,
    brightness: manifest.isLight ? "light" : "dark",
    colors,
    tokenColors,
  });
}

