/**
 * Syntax and surface tokens for SQL/JSON code editors — 1:1 port of
 * `lib/core/theme/querya_editor_theme.dart` (#2383). Same preset values as
 * the Flutter client (VS Code Dark+–like token hues); `lerp` is intentionally
 * not ported (animation-only, apply slice).
 */
import type { Color } from "./color";
import { queryaSurface } from "./colorTokens";
import { copyWithModel } from "./copyWith";
import {
  queryaMonoFontFamily,
  queryaMonoFontFamilyFallback,
} from "./typography";

export interface QueryaEditorTheme {
  readonly background: Color;
  readonly foreground: Color;
  readonly lineHighlight: Color;
  readonly selection: Color;
  readonly lineNumber: Color;
  readonly bracketMatch: Color;
  /** Chrome border around editor widgets; null falls back to the workbench borderSubtle. */
  readonly widgetBorder: Color | null;
  readonly comment: Color;
  readonly keyword: Color;
  readonly string: Color;
  readonly number: Color;
  readonly operator: Color;
  readonly function: Color;
  readonly type: Color;
  readonly fontFamily: string;
  readonly fontFamilyFallback: readonly string[];
  readonly fontSize: number;
}

/** Aligned with the dark workbench; VS Code Dark+–like token hues. */
export const queryaEditorDarkDefault: QueryaEditorTheme = Object.freeze({
  background: queryaSurface,
  foreground: 0xfff8fafc,
  lineHighlight: 0xff18181b,
  selection: 0xff264f78,
  lineNumber: 0xff858585,
  bracketMatch: 0x33006400,
  widgetBorder: null,
  comment: 0xff6a9955,
  keyword: 0xff569cd6,
  string: 0xffce9178,
  number: 0xffb5cea8,
  operator: 0xffd4d4d4,
  function: 0xffdcdcaa,
  type: 0xff4ec9b0,
  fontFamily: queryaMonoFontFamily,
  fontFamilyFallback: queryaMonoFontFamilyFallback,
  fontSize: 13,
});

export const queryaEditorLightDefault: QueryaEditorTheme = Object.freeze({
  background: 0xffffffff,
  foreground: 0xff1e293b,
  lineHighlight: 0xfff1f5f9,
  selection: 0xffadd6ff,
  lineNumber: 0xff237893,
  bracketMatch: 0x33006400,
  widgetBorder: null,
  comment: 0xff008000,
  keyword: 0xff0000ff,
  string: 0xffa31515,
  number: 0xff098658,
  operator: 0xff000000,
  function: 0xff795e26,
  type: 0xff267f99,
  fontFamily: queryaMonoFontFamily,
  fontFamilyFallback: queryaMonoFontFamilyFallback,
  fontSize: 13,
});

export function editorCopyWith(
  e: QueryaEditorTheme,
  patch: Partial<QueryaEditorTheme>,
): QueryaEditorTheme {
  return copyWithModel(e, patch);
}