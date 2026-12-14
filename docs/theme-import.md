# VS Code theme import (workbench colors)

Querya can apply a **subset** of VS Code theme JSON / JSONC `colors` to
`QueryaWorkbenchTheme`, `QueryaEditorTheme`, and the shadcn `ColorScheme`.

For the native Querya custom format (`querya.theme.v1`), see
**[theme-custom-json.md](theme-custom-json.md)**. Both formats will coexist; VS Code
import remains supported.

Imported `tokenColors` are persisted with the theme file and applied to SQL/JSON
syntax highlighting via `TokenStyleResolver` → `HighlighterTheme` (issue #46).

## Supported `colors` keys

| VS Code key | Querya target |
|-------------|---------------|
| `editor.background` | `workbench.editorBackground`, `editor.background` |
| `editor.foreground` | `editor.foreground`, `ColorScheme.foreground` |
| `editor.selectionBackground` | `editor.selection` |
| `editorLineNumber.foreground` | `editor.lineNumber` |
| `editorBracketMatch.background` | `editor.bracketMatch` |
| `editorWidget.border` | `editor.widgetBorder` (chrome border) |
| `sideBar.background` | `workbench.sidebarBackground` |
| `sideBar.foreground` | `workbench.mutedForeground` |
| `activityBar.background` | `workbench.canvas` |
| `tab.activeBackground` | `workbench.surface` |
| `statusBar.background` | `workbench.canvas` |
| `panel.background` | `workbench.surface` |
| `focusBorder` | `workbench.accent`, `ColorScheme.ring` |
| `input.background` | `workbench.surface` |
| `list.hoverBackground` | `ColorScheme.accent` |
| `gitDecoration.modifiedResourceForeground` | `workbench.gitModified` |
| `gitDecoration.untrackedResourceForeground` | `workbench.gitUntracked` |

Implementation: `lib/core/theme/parser/vscode_color_map.dart`,
`lib/core/theme/parser/querya_theme_from_vscode.dart` (Flutter) and the 1:1 TS
port `apps/tauri/src/theme/parser/vscodeColorMap.ts` +
`queryaThemeFromVsCode.ts` (Tauri, #2383) — the table above applies to both.

## Behavior

- **`type`**: selects brightness and default fallback
  (`QueryaTheme.darkDefault` / `lightDefault`) by the canonical rule (#2388,
  `themeType.ts`): `isDark = type != 'light'` — only a literal `light`
  (trimmed, case-insensitive) picks light; `dark`, `hc`, `hcLight` and a
  **missing** `type` are all dark.
- **Missing keys**: unchanged from the fallback theme.
- **Unknown keys**: ignored; in debug builds a line is printed to the console.
- **Invalid color values**: skipped for that key only.

## Color formats

Hex strings as in VS Code: `#RRGGBB`, `#RRGGBBAA`, `#RGB`, `#RGBA` (see
`parseVsCodeColor`).

## JSONC

Comments and trailing commas are stripped before parse (`stripJsonc`).

## Tauri app (parser port)

The Tauri app parses the same files with a **1:1 TS port** of `lib/core/theme/`
— `apps/tauri/src/theme/parser/` (#2383): JSONC/color parsing, the same 17-key
`vscodeColorMap.ts`, token-style resolution, `querya.theme.v1` manifest and
`queryaThemeFromVsCode.ts`. The file-IO half is Rust: `src-tauri/src/themes/`
commands `themes_list` / `themes_read` / `themes_copy` / `themes_install_url` /
`themes_dir` (#2387).

### Import-fidelity ceiling — scope, not a bug

VS Code documents roughly **730** `colors` keys; Querya maps **17 of them**
(the table above) — workbench chrome plus the editor surface is all the import
targets. The ceiling is **scope**: the other ~713 keys were never "discovered
broken". For visibility the pipeline reports **"N of 17 mapped"** per theme via
`formatVsCodeColorMappingDiagnostic` (`VsCodeColorMappingDiagnostic`), and
unknown / invalid keys surface through `onUnknownColorKey` / `onInvalidColorKey`.

### Per-key fallback (ported behavior)

| Case | Behavior |
|------|----------|
| Unknown key | Ignored; reported in the diagnostic (`unknownKeys`) and via `onUnknownColorKey` |
| Invalid color value | Skipped for **that one key** (`onInvalidColorKey`); the rest still apply |
| Missing key | Value from the dark/light preset selected by `type` is kept |
| Missing/odd `type` | Canonical brightness rule (#2388): anything but literal `light` → dark |

The one place Tauri reads **beyond** the picked file is the `"include"` chain
below — a deliberate deviation from Flutter, not a fidelity gap.

### Syntax highlighting (Tauri)

Imported `tokenColors` fold via `applyTokenColorsToEditor` (color-only —
`fontStyle` is dropped, same as Flutter) and reach CodeMirror 6 through
`buildEditorHighlightStyle` (`apps/tauri/src/theme/editorHighlightStyle.ts`,
#2384): a `HighlightStyle` swapped into the editor via a `Compartment` at the end
of the theme fade. The Theme Studio (visual editor with `querya.theme.v1`
export, #2390) is a **planned** slice, not landed yet.

## Include chains (Tauri)

VS Code themes inherit from a base theme with `"include"` — a path relative
to the *including* file, accepted as a string or an array of strings
(later array entries override earlier ones). The Tauri app resolves the
chain recursively; Flutter has **no** include handling, so a theme with zero
own colors (Dark+) imports nearly empty there. This is a deliberate Tauri
deviation: the single most likely "import looks broken" report of day one.

- **Base merged first**: each layer is deep-merged under the one above it,
  so the including theme's keys win. `colors` merges per key; arrays (like
  `tokenColors`) and scalars are replaced wholesale — a child without
  `tokenColors` keeps its base's.
- **Depth cap**: at most **5** include hops (`INCLUDE_MAX_DEPTH`). A deeper
  chain truncates with the nearest loaded base instead of walking forever.
- **Cycle guard**: a file already on the chain ends resolution — the layers
  merged so far are kept, so a mutual or self include loads instead of
  hanging.
- **Missing include**: a per-entry skip reason (`Include not found: "…"`),
  never a crash — the same drop-reason culture as the registry scan (M5).
- **Containment (#2441)**: an include that resolves OUTSIDE the themes root
  (a `..` walk or an absolute path past it) is a per-entry skip reason
  (`Include outside themes root: "…"`, the include as written) **before the
  read** — the reader is never called for an escaped path. The chain carries
  the root (`resolveThemeIncludes` / `loadThemeFromPath` take `rootDir`);
  the boundary is LEXICAL (path strings, the same normalize as the cycle
  guard) — a symlink inside the root that points past it still reads through
  (the `includeChain.ts` shortcut comment).

Each layer is read through the Rust `themes_read` command; resolution itself
is the TS loop `resolveThemeIncludes` (parser `includeChain.ts`), reached from
the picker/store through `loadThemeFromPath`. Fixtures:
`apps/tauri/fixtures/themes/dark_plus.json` + `dark_plus_base.json` — the
zero-color child plus a base carrying the full 17-key palette.

## Preferences UI

In **Preferences → Appearance**:

- **Theme mode** — Dark / Light / System
- **Theme** — built-in presets, bundled themes, and themes from the user themes folder
- **Import theme…** — pick `.json` / `.jsonc` and copy into the themes folder
- **Refresh themes** — rescan the themes folder (also runs automatically when files change; see below)
- **Install from URL…** — download a theme over HTTPS with optional SHA-256 checksum
- **Theme editor** — tweak workbench colors with live preview and export `querya.theme.v1`
- **Open themes folder** — reveal the app support `themes/` directory in the file manager
- **Reset appearance** — clears overrides and returns to Querya Dark

## Where theme files live

Querya loads themes from the **application support** directory (see
`lib/core/theme/theme_paths.dart`):

| Location | Purpose |
|----------|---------|
| `{appSupport}/themes/` | User-installed themes (`.json`, `.jsonc`) |
| `{appSupport}/themes/imported/` | Legacy import subdirectory (still scanned) |
| `assets/themes/` (bundled) | Built-in themes shipped with the app (e.g. Cyberpunk Neon) |

`{appSupport}` is normally the OS-specific support folder for Querya Desktop
(`com.queryahub.querya_desktop` / `com.queryahub.queryaDesktop`). In portable
mode it is the `QueryaData/` sidecar next to the binary — see
[packaging.md](packaging.md). Typical OS examples:

| OS | Example path |
|----|----------------|
| Linux | `~/.local/share/com.queryahub.querya_desktop/themes` |
| macOS | `~/Library/Application Support/com.queryahub.queryaDesktop/themes` |
| Windows | `%APPDATA%\QueryaHub\Querya Desktop\themes` |

On first launch after the bundle-id change, Querya copies an existing profile
from the legacy `com.example.*` support path when the new location has no
`querya.db` yet.

**Workflow:** copy or import a theme file into `themes/`. A **file watcher** (0.4.3+)
debounces changes under `themes/` and refreshes the registry automatically; use
**Refresh themes** if the list looks stale. A restart is not required after refresh.

**Accepted extensions:** `.json`, `.jsonc` (comments and trailing commas stripped before parse).

**Import via file picker** copies the file into `themes/` (deduplicated by content hash;
duplicate ids get a numeric suffix). Themes picked up from disk use the file basename
(VS Code format) or the `id` field (Querya custom format) as the registry id.

Legacy single-file import (`themes/imported.json` under older builds) is still migrated
into the registry on load when present.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---------|----------------|------------|
| Theme missing from picker after copy | Scan not run or file skipped as invalid | Click **Refresh themes**; verify `.json`/`.jsonc` and valid root object. Debug builds log skipped paths. |
| Import fails immediately | Unsupported file or empty `colors` (VS Code) | Use VS Code theme JSON with a `colors` section, or Querya custom JSON per [theme-custom-json.md](theme-custom-json.md). |
| Theme imports with preset colors | `include` chain base file missing or chain truncated | Copy the base `.json` next to the theme (the include path is relative to the including file); see [Include chains](#include-chains-tauri). |
| JSONC import fails | Trailing commas/comments in strict JSON tool | Querya strips JSONC on import; ensure the file still has a single root object after stripping. |
| *Selected theme failed to load. Using Querya Dark.* on startup | Selected file deleted or corrupted | Replace or remove the file; select a working theme. See [theme-custom-json.md](theme-custom-json.md#troubleshooting). |
| Picker slow with many themes | Large registry list | Expected: picker uses `ListView.builder` and search; report regressions if opening Preferences lags with 50+ themes. |
| SQL colors unchanged | Theme has no `tokenColors` | Add VS Code-style `tokenColors` to the file; only imported/registry themes with rules affect syntax highlighting. |
| Title bar wrong color | Window chrome not synced | Switch theme again; file an issue if title bar stays on preset colors with a custom registry theme active. |

## User overrides (#45)

User customizations are stored as VS Code keys → hex strings in
`theme_overrides_json` (`AppSettings`). Merge order:

```
effectiveColors = merge(importedTheme.colors, userOverrides)
```

Built-in preset defaults apply for keys not present in the merged map.

API: `ThemeController.setWorkbenchColor(key, color?)`,
`ThemeController.clearColorOverrides()` (user layer only).

## Remote install from URL (0.4.3+)

**Preferences → Appearance → Install from URL…** downloads a theme over **HTTPS only**
and imports it into `{appSupport}/themes/` using the same deduplication rules as
**Import theme…**.

- Public HTTPS URLs only (no `http://`, no private/loopback hosts in release builds).
- Optional **SHA-256** checksum in the dialog or as `?sha256=` on the URL.
- Invalid JSON or checksum mismatch aborts install; nothing is written to the themes folder.
- No silent background downloads — install runs only after you confirm in the dialog.

Trust model: treat remote theme URLs like any untrusted file; prefer checksums from a
known publisher. Signature verification is not implemented yet.

Implementation: `lib/core/theme/theme_remote_install_service.dart`,
`lib/core/market/marketplace_client.dart` (stub for future Explore UI).

## Sample themes (manual import)

- `themes/samples/cyberpunk-neon.json` — cyberpunk dark preset for UI + SQL/JSON tokens
- `themes/samples/cyberpunk-neon.jsonc` — same, JSONC variant

## Fixtures (tests)

- `test/fixtures/themes/dark_subset.json`
- `test/fixtures/themes/light_subset.json`
- `test/fixtures/themes/with_unknown_keys.json`
