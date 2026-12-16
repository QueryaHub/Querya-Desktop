//! #2387: the themes wire contract — the Rust scan/read/copy/install
//! commands the PreferencesDialog theme actions ride on. The scan gate
//! runs in Rust (every drop WITH its reason); the full theme build
//! (colors → QueryaTheme) is the TS parser's job (#2383).
import { invoke } from "@tauri-apps/api/core";

/// One scanned theme — the scan gate's output (the `scanThemeFile`
/// contract: id/name/format/isDark/contentHash).
export interface ThemeEntry {
  id: string;
  name: string;
  format: "queryaCustom" | "vscode";
  /** Canonical brightness rule (#2388): dark unless type is `light`. */
  isDark: boolean;
  /** FNV-1a 32-bit hex of the file content — the dedupe ingredient. */
  contentHash: string;
  fileName: string;
  path: string;
}

/// One silent drop WITH its reason (M5): the UI lists these instead of
/// the theme mysteriously not being there.
export interface ThemeSkip {
  file: string;
  reason: string;
}

/// The whole scan: what loaded, what dropped and why.
export interface ThemeScan {
  themes: ThemeEntry[];
  skipped: ThemeSkip[];
}

/// The install-progress event payload ("themes-install-progress") — the
/// ext-install-progress shape (phase + percent).
export interface ThemesInstallProgress {
  phase: string;
  percent: number;
}

/// The theme catalog: every `.json`/`.jsonc` theme under the themes
/// directory. A missing directory is the first run — an empty scan.
export function themesList(): Promise<ThemeScan> {
  return invoke("themes_list");
}

/// Read one theme file's raw content (the parser and the #2386
/// include-chain ride on it). A missing file rejects.
export function themesRead(path: string): Promise<string> {
  return invoke("themes_read", { path });
}

/// Import one picked theme file into the themes directory (slug naming,
/// content-hash dedupe, id-collision suffixes).
export function themesCopy(path: string): Promise<ThemeEntry> {
  return invoke("themes_copy", { path });
}

/// Install a theme from a remote URL: HTTPS policy + required SHA-256
/// (argument or `?sha256=`) + fail-closed verify + the picker's import.
export function themesInstallUrl(
  url: string,
  sha256?: string,
): Promise<ThemeEntry> {
  return invoke("themes_install_url", { url, sha256: sha256 ?? null });
}

/// The themes directory — created on first reveal so the open-folder
/// button works on a fresh install too.
export function themesDir(): Promise<string> {
  return invoke("themes_dir");
}
