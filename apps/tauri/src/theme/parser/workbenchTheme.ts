/**
 * Workbench (non-editor) color tokens — sidebar, chrome, status, git
 * decorations. 1:1 port of `lib/core/theme/querya_workbench_theme.dart`
 * (#2383): same preset values as the Flutter client so imported themes do
 * not drift. `lerp` is intentionally not ported — it only feeds the theme
 * cross-fade animation (apply slice, parent #2096).
 */
import type { Color } from "./color";
import {
  queryaAccentCyan,
  queryaAccentCyanLight,
  queryaBorderSubtle,
  queryaCanvas,
  queryaMutedLabel,
  queryaOnAccent,
  queryaSurface,
} from "./colorTokens";
import { copyWithModel } from "./copyWith";

export interface QueryaWorkbenchTheme {
  readonly canvas: Color;
  readonly surface: Color;
  readonly sidebarBackground: Color;
  readonly editorBackground: Color;
  readonly borderSubtle: Color;
  readonly accent: Color;
  readonly onAccent: Color;
  readonly mutedForeground: Color;
  readonly destructive: Color;
  readonly success: Color;
  readonly warning: Color;
  readonly gitModified: Color;
  readonly gitUntracked: Color;
  /** Base colour of elevation shadows; callers pick the alpha. */
  readonly shadow: Color;
}

/** Matches the Flutter `QueryaColors` / dark UI defaults. */
export const queryaWorkbenchDarkDefault: QueryaWorkbenchTheme = Object.freeze({
  canvas: queryaCanvas,
  surface: queryaSurface,
  sidebarBackground: queryaCanvas,
  editorBackground: queryaSurface,
  borderSubtle: queryaBorderSubtle,
  accent: queryaAccentCyan,
  onAccent: queryaOnAccent,
  mutedForeground: queryaMutedLabel,
  destructive: 0xffef4444,
  success: 0xff4caf50,
  warning: 0xffe88c30,
  gitModified: 0xffe88c30,
  gitUntracked: 0xff2eb88a,
  shadow: 0xff000000,
});

/** Built-in light preset (slate-like canvas, high-contrast cyan brand accent). */
export const queryaWorkbenchLightDefault: QueryaWorkbenchTheme = Object.freeze({
  canvas: 0xfffafafa,
  surface: 0xffffffff,
  sidebarBackground: 0xfff4f4f5,
  editorBackground: 0xffffffff,
  borderSubtle: 0xffe4e4e7,
  accent: queryaAccentCyanLight,
  onAccent: 0xffffffff,
  mutedForeground: 0xff64748b,
  destructive: 0xffdc2626,
  success: 0xff16a34a,
  warning: 0xffd97706,
  gitModified: 0xffd97706,
  gitUntracked: 0xff16a34a,
  shadow: 0xff0f172a,
});

export function workbenchCopyWith(
  w: QueryaWorkbenchTheme,
  patch: Partial<QueryaWorkbenchTheme>,
): QueryaWorkbenchTheme {
  return copyWithModel(w, patch);
}