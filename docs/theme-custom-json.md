# Querya custom theme JSON (`querya.theme.v1`)

Querya supports two theme file formats:

| Format | Root marker | Import | Docs |
|--------|-------------|--------|------|
| **Querya custom** | `"schema": "querya.theme.v1"` | **Supported** — registry / themes folder | this document |
| **VS Code** | `"colors"` object (no `schema`) | **Supported today** | [theme-import.md](theme-import.md) |

VS Code JSON/JSONC import remains fully supported. The custom format is a first-class
Querya schema with explicit `shadcn_colors` and `editor_colors` sections instead of
VS Code workbench key names.

## Purpose

- Ship themes that map directly to Querya runtime models (`ColorScheme`,
  `QueryaEditorTheme`, `QueryaWorkbenchTheme`) without VS Code key indirection.
- Keep theme list scans lightweight: read metadata and color maps as strings; build
  `QueryaTheme` only when a theme is selected.
- Scale to 50+ installed themes with predictable fallback behavior.

Implementation (planned): `lib/core/theme/parser/querya_theme_manifest.dart` and
registry services described in
[theme-parser-implementation-tasks.md](theme-parser-implementation-tasks.md).

## Root object

### Required fields

| Field | Type | Description |
|-------|------|-------------|
| `schema` | string | Must be exactly `querya.theme.v1`. |
| `id` | string | Stable machine id (slug). Used for filenames and settings. Lowercase letters, digits, hyphens recommended. |
| `name` | string | Human-readable label shown in Preferences. |
| `type` | string | `"dark"`, `"light"`, `"hc"` or `"hcLight"`. Selects fallback preset (`QueryaTheme.darkDefault` / `QueryaTheme.lightDefault`) under the [canonical brightness rule](#canonical-brightness-rule-2388): only the literal `light` picks the light preset. |
| `shadcn_colors` | object | String map → shadcn `ColorScheme` tokens. May be `{}`; missing keys fall back to the preset. |
| `editor_colors` | object | String map → editor and workbench tokens. May be `{}`; missing keys fall back to the preset. |

### Optional fields

| Field | Type | Description |
|-------|------|-------------|
| `tokenColors` | array | VS Code–compatible syntax rules (same shape as VS Code themes). Applied to SQL/JSON highlighting. |
| `description` | string | Short summary for theme picker / marketplace. |
| `author` | string | Author or org name. |
| `version` | string | Theme package version (informational). |
| `homepage` | string | Project or theme homepage URL. |
| `license` | string | SPDX or plain-text license id (e.g. `MIT`). |
| `preview` | string | Preview image URL or relative asset path (stored only; not fetched by the registry). |
| `tags` | string array | Search/filter labels (e.g. `dark`, `neon`). |

Unknown root fields are ignored. In debug builds the parser may log skipped keys.

## Color string formats

All color values are hex strings. The parser reuses `parseVsCodeColor` (via a thin
Querya wrapper) and accepts:

| Format | Example | Notes |
|--------|---------|-------|
| `#RRGGBB` | `"#22D3EE"` | Most common |
| `RRGGBB` | `"22D3EE"` | `#` optional |
| `#RRGGBBAA` | `"#FF22D3EE"` | Alpha last (VS Code style) |
| `RRGGBBAA` | `"FF22D3EE"` | `#` optional |
| `#RGB` | `"#F0A"` | Expanded to `#FF00AA` |
| `#RGBA` | `"#F0A8"` | Expanded to `#FF00AA88` |

Invalid optional color values are **skipped** for that key; the fallback preset value
is used instead. Empty strings are treated as invalid.

## `shadcn_colors` keys

Maps to `shadcn_flutter.ColorScheme` (see `QueryaTheme.colorScheme`).

| Key | Role |
|-----|------|
| `background` | App / page background |
| `foreground` | Primary text |
| `card` | Card surface |
| `cardForeground` | Text on cards |
| `popover` | Popover / dropdown surface |
| `popoverForeground` | Text on popovers |
| `primary` | Primary actions |
| `primaryForeground` | Text on primary |
| `secondary` | Secondary surfaces |
| `secondaryForeground` | Text on secondary |
| `muted` | Muted surfaces |
| `mutedForeground` | Muted labels |
| `accent` | Hover / accent fills |
| `accentForeground` | Text on accent |
| `destructive` | Destructive actions |
| `destructiveForeground` | Text on destructive |
| `border` | Borders |
| `input` | Input borders / fills |
| `ring` | Focus ring |
| `chart1` … `chart5` | Chart palette |

Brightness comes from `type`, not from individual colors — see the
[canonical brightness rule](#canonical-brightness-rule-2388) below.

## Canonical brightness rule (#2388)

A theme is **dark unless its `type` is exactly `light`**:

```
isDark = type != 'light'
```

- `dark` → dark, `hc` → dark (high-contrast), `hcLight` → dark — the literal
  string `light` is the only type that selects the light side. Comparison is
  case-insensitive and trimmed; an unknown `type` fails parsing.
- A VS Code theme **without** `type` is dark too (missing type falls back to
  the dark preset), so both formats follow the same rule.
- This one rule is canonical for **both clients**: the Flutter registry scan
  (`themeTypeIsDark` in `lib/core/theme/theme_definition.dart`, used at every
  scan site) and the builders (`QueryaThemeManifest.isDark`,
  `queryaThemeFromManifest`, the VS Code import fallback) compute it
  identically — the registry's `isDark` and the loaded theme's `Brightness`
  never disagree. The Tauri client must reproduce the rule when it ports the
  picker (#2096).

## `editor_colors` keys

One map feeds both `QueryaEditorTheme` and `QueryaWorkbenchTheme`.

### Editor (syntax surface)

| Key | Target |
|-----|--------|
| `background` | Editor background |
| `foreground` | Default text |
| `lineHighlight` | Current line highlight |
| `selection` | Selection background |
| `lineNumber` | Gutter numbers |
| `bracketMatch` | Matching bracket highlight |
| `widgetBorder` | Editor chrome border |
| `comment` | Comment token (fallback when no `tokenColors` match) |
| `keyword` | Keyword token |
| `string` | String token |
| `number` | Numeric token |
| `operator` | Operator token |
| `function` | Function token |
| `type` | Type name token |

### Workbench (chrome)

| Key | Target |
|-----|--------|
| `canvas` | Main app canvas (title bar, status areas) |
| `surface` | Raised panels, tabs |
| `sidebarBackground` | Explorer / sidebar |
| `editorBackground` | Editor pane chrome (may differ from syntax `background`) |
| `mutedForeground` | Secondary labels |
| `accent` | Brand / focus accent |
| `onAccent` | Text/icons on accent |
| `borderSubtle` | Subtle dividers |
| `destructive` | Error / delete emphasis |
| `success` | Success state |
| `warning` | Warning state |
| `gitModified` | Git modified decoration |
| `gitUntracked` | Git untracked decoration |

If `background` appears without `canvas`, the parser does **not** auto-map it unless
explicitly documented in a future schema revision. Prefer `canvas` and
`editorBackground`.

## `tokenColors`

Same structure as VS Code themes: array of objects with `scope` (string or array),
optional `name`, and `settings.foreground` / `settings.background` / `settings.fontStyle`.

Querya applies these through `TokenStyleResolver` → SQL/JSON highlighters. See
[theme-import.md](theme-import.md) for behavior notes.

## Fallback and error handling

| Situation | Behavior |
|-----------|----------|
| Missing optional color key | Use value from `QueryaTheme.darkDefault` or `QueryaTheme.lightDefault` (based on `type`). |
| Invalid optional color | Skip key; use fallback value. |
| Missing required root field (`schema`, `id`, `name`, `type`, `shadcn_colors`, `editor_colors`) | Parsing fails; theme is not loaded. |
| Wrong `schema` value | Parsing fails. |
| Invalid `type` | Parsing fails. |
| Broken file at startup (selected theme) | App starts with **Querya Dark**; error surfaced in Preferences (planned). User setting is not deleted. |
| Broken file in directory scan | Skipped or shown as disabled in picker (planned); scan does not crash the app. |

## JSONC

Comments and trailing commas are allowed in `.jsonc` files. The shared preprocessor
`stripJsonc` runs before `jsonDecode` (same as VS Code import).

## Minimal example

Only required fields; all colors come from Querya Dark defaults:

```json
{
  "schema": "querya.theme.v1",
  "id": "querya-dark-clone",
  "name": "Querya Dark (minimal)",
  "type": "dark",
  "shadcn_colors": {},
  "editor_colors": {}
}
```

## Full example (dark)

```json
{
  "schema": "querya.theme.v1",
  "id": "cyberpunk-neon",
  "name": "Cyberpunk Neon",
  "type": "dark",
  "description": "Neon cyberpunk preset for Querya workbench and SQL editor.",
  "author": "QueryaHub",
  "version": "1.0.0",
  "shadcn_colors": {
    "background": "#09090B",
    "foreground": "#F8FAFC",
    "card": "#111113",
    "cardForeground": "#F8FAFC",
    "popover": "#111113",
    "popoverForeground": "#F8FAFC",
    "primary": "#00F5FF",
    "primaryForeground": "#020617",
    "secondary": "#18181B",
    "secondaryForeground": "#F8FAFC",
    "muted": "#18181B",
    "mutedForeground": "#94A3B8",
    "accent": "#FF2A6D",
    "accentForeground": "#F8FAFC",
    "destructive": "#EF4444",
    "destructiveForeground": "#F8FAFC",
    "border": "#27272A",
    "input": "#27272A",
    "ring": "#00F5FF",
    "chart1": "#00F5FF",
    "chart2": "#FF2A6D",
    "chart3": "#FCEE09",
    "chart4": "#BD00FF",
    "chart5": "#39FF14"
  },
  "editor_colors": {
    "background": "#0A0A14",
    "foreground": "#E8F4FF",
    "selection": "#FF2A6D44",
    "lineNumber": "#4A3F7A",
    "bracketMatch": "#00F5FF33",
    "widgetBorder": "#00F5FF66",
    "canvas": "#050508",
    "surface": "#14102A",
    "sidebarBackground": "#0C0820",
    "editorBackground": "#0A0A14",
    "mutedForeground": "#8B7CF8",
    "accent": "#00F5FF",
    "onAccent": "#020617",
    "borderSubtle": "#27272A",
    "destructive": "#EF4444",
    "gitModified": "#FCEE09",
    "gitUntracked": "#39FF14"
  },
  "tokenColors": [
    {
      "name": "Comments",
      "scope": ["comment", "comment.line"],
      "settings": { "foreground": "#5C4D8A", "fontStyle": "italic" }
    },
    {
      "name": "Keywords",
      "scope": ["keyword", "keyword.control"],
      "settings": { "foreground": "#FF2A6D", "fontStyle": "bold" }
    },
    {
      "name": "Strings",
      "scope": ["string"],
      "settings": { "foreground": "#FCEE09" }
    }
  ]
}
```

## VS Code format vs Querya custom

| | VS Code JSON/JSONC | Querya custom |
|--|-------------------|---------------|
| Detection | No `schema`; has `colors` | `"schema": "querya.theme.v1"` |
| UI colors | VS Code keys (`editor.background`, `sideBar.background`, …) | `shadcn_colors` + `editor_colors` Querya keys |
| Stable id | File name only | Required `id` field |
| Import today | **Yes** — themes folder or Preferences → Import theme | **Yes** — themes folder or Preferences → Import theme |
| Syntax tokens | `tokenColors` | `tokenColors` (same) |

To convert a VS Code theme manually, map keys using
[theme-import.md](theme-import.md) and place workbench values into `editor_colors`;
derive shadcn tokens from your palette or leave `{}` to use preset defaults.

VS Code themes that inherit via `"include"` (zero own colors, like Dark+)
resolve their chain in the Tauri app — depth cap, cycle guard and
base-merged-first documented under
[Include chains](theme-import.md#include-chains-tauri). Flutter has no
include handling and imports such themes nearly empty (the Tauri deviation).

## Installing custom themes

1. Create a `.json` file with `"schema": "querya.theme.v1"` (see examples above).
2. Copy it into the app support **themes folder** (`{appSupport}/themes/`). See
   [theme-import.md](theme-import.md) for platform-specific paths and the
   **Open themes folder** button in Preferences.
3. In **Preferences → Appearance**, click **Refresh themes** (or wait for the folder watcher) and select your theme.

The registry scans `.json` and `.jsonc` files on refresh and when the themes folder changes.
Invalid files are skipped (logged in debug builds). Required fields: `schema`, `id`,
`name`, `type`, `shadcn_colors`, `editor_colors` (the color maps may be empty `{}`).

Built-in bundled themes (under `assets/themes/`) ship with the app and do not require
manual installation.

## Visual editor — Theme Studio (Preferences)

Use **Edit theme colors…** in **Preferences → Appearance** to open the **Theme Studio**:
every color token of `querya.theme.v1` (all `shadcn_colors`, the editor and the
workbench keys of `editor_colors`) edits live — each change previews through the
app without persisting, **Done** returns the previous theme, **Reset from current**
reloads the draft.

**Export theme…** saves a `querya.theme.v1` JSON file through the save dialog:

- **The export writes the full token set** — every key the schema can express
  (the Flutter editor's 10-field MVP re-export wart is not carried over).
- **Round-trip**: export → import → identical palette. Values write as `#RRGGBB`,
  or `#AARRGGBB` for translucent colors (alpha FIRST — the order
  `parseQueryaThemeColor` reads; VS Code's alpha-last order would flip channels).
- A theme with no `querya.theme.v1` file behind it (a preset or a VS Code
  import) exports as an edited copy: `"<id>-edited"` / `"<name> (edited)"`.
  A scanned custom-theme file keeps its identity — save it back into the
  themes folder and **Refresh themes**.
- `tokenColors` ride along untouched; `widgetBorder` stays absent while the
  theme has none (the parser keeps it `null`); `workbench.shadow` has no v1
  key and re-imports from the preset.
- A theme-source export writes `type` `dark` or `light` — the model only knows
  brightness, so an `hc` theme exports as `dark`.

Import the file via **Import theme…** or copy it into the themes folder.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---------|----------------|------------|
| Theme file not in picker | Invalid JSON, missing required fields, or wrong extension | Fix `schema`, `id`, `name`, `type`, `shadcn_colors`, `editor_colors`; use `.json` or `.jsonc`; click **Refresh themes**. In debug builds, skipped files log to the console. |
| Import dialog reports an error | Parse failure or empty VS Code `colors` | Open the file in an editor; validate JSON/JSONC; for VS Code format ensure a non-empty `colors` object. |
| *Selected theme failed to load. Using Querya Dark.* | Persisted theme id points to a missing or broken file | Restore the file under `themes/`, or pick another theme in Preferences. Settings are kept so you can fix the file and **Refresh themes**. |
| Colors look wrong or default | Invalid hex for a key | Invalid optional colors are **skipped** (preset fallback used). Check `#RRGGBB` / `#RRGGBBAA` formats in [Color string formats](#color-string-formats). |
| Duplicate theme names in picker | Same `id` with different content imported twice | Registry suffixes ids (`my-theme-2`). Rename files or ids to avoid confusion. |
| Dropped file not visible | Watcher debounce / invalid file | Wait a moment after copy, or click **Refresh themes**; validate required fields and `.json`/`.jsonc` extension. |

## Related docs

- [Theme import (VS Code)](theme-import.md)
- [Theme system overview](theme.md)
- [Implementation plan](theme-parser-implementation-tasks.md)
- Sample VS Code themes: `themes/samples/cyberpunk-neon.json`
