# theme/parser

VS Code / Querya theme parser — TS port of `lib/core/theme/` (#2383,
parent #2096). The whole import pipeline stands on this slice: the picker,
store and apply issues build on it.

No barrel (#2717 m14): the old `index.ts` re-exported every module with
`export *` for two test importers; the tests now point at the source
modules directly, so import from `./<module>` — one file per Dart twin.

Port map (flutter → TS):

- `jsonc_preprocessor.dart` → `jsonc.ts` (stripJsonc, hand-port)
- `color_parser.dart` → `color.ts` (RRGGBBAA vs AARRGGBB stay separate)
- `color_contrast.dart` → `contrast.ts` (legibleSecondaryLabel fallback)
- `querya_colors.dart` / `querya_typography.dart` → `colorTokens.ts`, `typography.ts`
- `querya_workbench_theme.dart` / `querya_editor_theme.dart` /
  `querya_ui_colors.dart` / `querya_theme.dart` → `workbenchTheme.ts`,
  `editorTheme.ts`, `uiColors.ts`, `queryaTheme.ts` (colorsFromWorkbench)
- `theme_definition.dart` (themeTypeIsDark, #2388) → `themeType.ts`; the
  registry's definition scan → `themeDefinition.ts`; its load half →
  `themeScan.ts`
- `vscode_theme_manifest.dart` → `vscodeThemeManifest.ts`
- `vscode_color_map.dart` → `vscodeColorMap.ts` (the verified 17-key map
  plus the "N of 17 mapped" diagnostic)
- `vscode_colors_merge.dart` → `vscodeColorsMerge.ts`
- `token_style_resolver.dart` → `tokenStyleResolver.ts` (longest prefix)
- `apply_token_colors_to_editor.dart` → `applyTokenColorsToEditor.ts`
- `token_colors_codec.dart` / `token_colors_highlighter_config.dart` →
  `tokenColorsCodec.ts` / `tokenColorsHighlighterConfig.ts`
- `querya_theme_manifest.dart` → `queryaThemeManifest.ts` (querya.theme.v1)
- `querya_theme_color_scheme.dart` / `querya_workbench_theme_from_manifest.dart`
  / `querya_editor_theme_from_manifest.dart` / `querya_theme_from_manifest.dart`
  → the same-named `querya*.ts` modules
- `querya_theme_from_vscode.dart` → `queryaThemeFromVsCode.ts`