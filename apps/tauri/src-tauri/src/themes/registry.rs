//! Discovery: the themes-directory scan (#2387) — Flutter culture:
//! `ThemeRegistryService`'s definition half (`theme_registry_service.dart`,
//! ported to TS in #2383): a scan never throws, a broken file is skipped
//! PER ENTRY WITH ITS REASON (M5 — a vanished theme is diagnosable), and a
//! missing directory is the first run, not an error.
//!
//! The identity source is the FILE itself (a theme IS its JSON): `.json`
//! and `.jsonc` files, JSONC stripped before parse (docs/theme-import.md).
//! The full theme build (colors → `QueryaTheme`) belongs to the TS parser;
//! this scan carries the metadata the picker/list needs.

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use super::jsonc::strip_jsonc;

/// The custom-theme schema this build recognises (TS `queryaThemeSchemaV1`).
pub const QUERYA_THEME_SCHEMA_V1: &str = "querya.theme.v1";

/// Custom theme types accepted at scan time (#2383/#2388 vocabulary).
const CUSTOM_THEME_TYPES: [&str; 4] = ["dark", "light", "hc", "hclight"];

/// The theme file's dialect — the wire text matches the TS parser's
/// `ThemeFormat` union.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThemeFormat {
    /// `schema: "querya.theme.v1"` — id/name/type are required.
    QueryaCustom,
    /// A VS Code theme JSON — every object root is a definition; the name
    /// falls back to the file stem.
    Vscode,
}

/// One scanned theme — the scan gate's output (the TS `scanThemeFile`
/// contract: id/name/format/isDark/contentHash).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeEntry {
    pub id: String,
    pub name: String,
    pub format: ThemeFormat,
    /// Canonical brightness rule (#2388): dark unless the type is exactly
    /// `light` (case-insensitive, trimmed); a missing type maps to dark.
    pub is_dark: bool,
    /// FNV-1a 32-bit hex of the file content — the dedupe ingredient
    /// (Flutter `stableCacheKey` parity).
    pub content_hash: String,
    pub file_name: String,
    pub path: PathBuf,
}

/// One silent drop WITH its reason (M5): the UI lists these instead of the
/// theme mysteriously not being there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeSkip {
    pub file: String,
    pub reason: String,
}

/// The whole scan: what loaded, what dropped and why.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeScan {
    pub themes: Vec<ThemeEntry>,
    pub skipped: Vec<ThemeSkip>,
}

/// The scan identity of one theme file (the definition half — no colors).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedTheme {
    pub id: String,
    pub name: String,
    pub format: ThemeFormat,
    pub is_dark: bool,
    pub content_hash: String,
}

/// Canonical brightness rule (#2388) — `themeTypeIsDark` in the TS parser:
/// a theme is dark unless its type is exactly `light`; a missing type maps
/// to dark (the builder fallback).
pub fn theme_type_is_dark(theme_type: Option<&str>) -> bool {
    match theme_type {
        None => true,
        Some(t) => t.trim().to_lowercase() != "light",
    }
}

/// FNV-1a 32-bit hash of the UTF-8 content, lowercase hex padded to 8 —
/// the same `stableCacheKey` ingredient as the TS parser and the Flutter
/// registry (identical arithmetic, identical output).
pub fn content_hash(content: &str) -> String {
    let mut hash: u32 = 0x811c9dc5;
    for byte in content.as_bytes() {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    format!("{hash:08x}")
}

/// A JSON string field the way the TS parser stringifies it (`String(v)`:
/// numbers and booleans stringify, everything else reads as absent).
fn string_field(root: &Value, key: &str) -> Option<String> {
    match root.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

/// Strip JSONC + decode; the root must be a JSON object, else the
/// "Invalid JSON" skip reason (the TS `decodeThemeRoot` contract).
pub fn decode_root(raw: &str) -> Result<Value, String> {
    let stripped = strip_jsonc(raw);
    let value: Value =
        serde_json::from_str(&stripped).map_err(|e| format!("Invalid JSON: {e}"))?;
    if !value.is_object() {
        return Err("Invalid JSON: the theme root is not an object".to_owned());
    }
    Ok(value)
}

/// The scan gate: raw content + file name → identity, or the skip reason.
/// `file_name` (with extension) backs the VS Code name/id fallback.
pub fn inspect(raw: &str, file_name: &str) -> Result<ScannedTheme, String> {
    let root = decode_root(raw)?;
    let schema = root.get("schema").and_then(Value::as_str);
    if schema == Some(QUERYA_THEME_SCHEMA_V1) {
        custom_identity(&root)
    } else {
        Ok(vscode_identity(&root, file_name))
    }
}

fn custom_identity(root: &Value) -> Result<ScannedTheme, String> {
    let id = string_field(root, "id").map(|v| v.trim().to_owned());
    let name = string_field(root, "name").map(|v| v.trim().to_owned());
    let theme_type = string_field(root, "type")
        .map(|v| v.trim().to_lowercase())
        .unwrap_or_default();

    let id = id.filter(|v| !v.is_empty());
    let name = name.filter(|v| !v.is_empty());
    let (Some(id), Some(name)) = (id, name) else {
        return Err("Missing required custom theme fields".to_owned());
    };
    if !CUSTOM_THEME_TYPES.contains(&theme_type.as_str()) {
        return Err(format!("Invalid custom theme type {theme_type:?}"));
    }

    Ok(ScannedTheme {
        id,
        name,
        format: ThemeFormat::QueryaCustom,
        is_dark: theme_type_is_dark(Some(&theme_type)),
        content_hash: String::new(), // filled by the caller (has the raw)
    })
}

fn vscode_identity(root: &Value, file_name: &str) -> ScannedTheme {
    let stem = file_stem(file_name);
    let raw_name = string_field(root, "name")
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty());
    let theme_type = string_field(root, "type").map(|v| v.trim().to_lowercase());
    ScannedTheme {
        id: stem.clone(),
        name: raw_name.unwrap_or(stem),
        format: ThemeFormat::Vscode,
        is_dark: theme_type_is_dark(theme_type.as_deref()),
        content_hash: String::new(),
    }
}

/// The basename without extension (the VS Code id/name fallback).
pub fn file_stem(file_name: &str) -> String {
    let name = file_name.rsplit('/').next().unwrap_or(file_name);
    match name.rfind('.') {
        Some(dot) if dot > 0 => name[..dot].to_owned(),
        _ => name.to_owned(),
    }
}

/// Read one theme file and run the scan gate on it.
pub fn inspect_file(path: &Path) -> Result<ScannedTheme, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("theme file unreadable: {e}"))?;
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut scanned = inspect(&raw, &file_name)?;
    scanned.content_hash = content_hash(&raw);
    Ok(scanned)
}

/// Scan one directory for themes. A missing directory is NOT an error —
/// it is the first run (or a fresh install without themes yet). Only
/// `.json`/`.jsonc` FILES count; dot-files are editor/OS residue (the
/// registry's skip rule); every other drop carries its reason.
pub fn scan_directory(dir: &Path) -> ThemeScan {
    let mut scan = ThemeScan::default();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return scan,
    };
    // Collect first: the iterator borrows `dir`, the drop reasons borrow
    // entry names — keeping both alive across the loop is easier than
    // interleaving (the registry's shape).
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let is_theme_ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("json") || e.eq_ignore_ascii_case("jsonc"))
            .unwrap_or(false);
        if !is_theme_ext {
            // Not a theme file at all (docs: .json/.jsonc accepted) —
            // ignored like the registry ignores dot-folders, not a drop.
            continue;
        }
        files.push((name, path));
    }
    files.sort_by(|a, b| a.0.cmp(&b.0)); // stable, readable order
    // #2702: two files carrying one id (hand-edited dir, case-insensitive
    // FS) used to both load and the id-keyed UI picked arbitrarily — the
    // first in filename order wins, the rest skip with a reason.
    let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (name, path) in files {
        match inspect_file(&path) {
            Ok(scanned) if !seen_ids.insert(scanned.id.clone()) => scan.skipped.push(
                ThemeSkip {
                    file: name,
                    reason: "Duplicate theme id — an earlier file (filename order) already defines it".to_owned(),
                },
            ),
            Ok(scanned) => scan.themes.push(ThemeEntry {
                id: scanned.id,
                name: scanned.name,
                format: scanned.format,
                is_dark: scanned.is_dark,
                content_hash: scanned.content_hash,
                file_name: name,
                path,
            }),
            Err(reason) => scan.skipped.push(ThemeSkip { file: name, reason }),
        }
    }
    scan
}

/// The themes directory: `QUERYA_THEMES_DIR` → portable `{QueryaData}/themes`
/// (#2106, Flutter `ThemePaths` parity) → `~/.querya/themes` — the
/// extensions registry's resolution shape (`install_directory`), so a
/// test or sandbox can redirect the install without a home rewrite.
pub fn themes_directory() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("QUERYA_THEMES_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Some(root) = crate::portable::resolve_portable_root() {
        return Some(root.join("themes"));
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()?;
    Some(PathBuf::from(home).join(".querya").join("themes"))
}

/// Read one theme file's raw content — the TS include-chain resolution
/// (#2386) and the theme builder ride on it. A missing file is an ERROR
/// (the caller turns it into a per-entry skip reason, never a crash).
pub fn read_theme_file(path: &str) -> Result<String, String> {
    let file = Path::new(path);
    if !file.is_file() {
        return Err(format!("theme file not found: {path}"));
    }
    std::fs::read_to_string(file)
        .map_err(|e| format!("{}: {e}", file.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "querya-themes-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("dir");
        dir
    }

    fn write_theme(dir: &Path, name: &str, content: &str) {
        std::fs::write(dir.join(name), content).expect("theme file");
    }

    #[test]
    fn the_content_hash_matches_the_ts_parser_vector() {
        // The FNV-1a 32-bit contract — the same vector the TS
        // `contentHashOf` and the Flutter registry produce.
        assert_eq!(content_hash(""), "811c9dc5");
        assert_eq!(content_hash("a"), "e40c292c");
        assert_eq!(content_hash("foobar"), "bf9cf968");
    }

    #[test]
    fn the_brightness_rule_is_the_canonical_one() {
        // #2388: dark unless the type is exactly `light`.
        assert!(theme_type_is_dark(None));
        assert!(theme_type_is_dark(Some("dark")));
        assert!(theme_type_is_dark(Some("hc")));
        assert!(theme_type_is_dark(Some("HC")));
        assert!(theme_type_is_dark(Some("hclight")));
        assert!(!theme_type_is_dark(Some("light")));
        assert!(!theme_type_is_dark(Some(" LiGHT ")));
    }

    #[test]
    fn a_good_custom_and_vscode_theme_scan() {
        let dir = tmp_dir("good");
        write_theme(
            &dir,
            "custom.json",
            r#"{"schema":"querya.theme.v1","id":"q.dark","name":"Q Dark","type":"dark"}"#,
        );
        write_theme(
            &dir,
            "vscode.json",
            r##"{"name":"VS Code Theme","type":"dark","colors":{"editor.background":"#000"}}"##,
        );

        let scan = scan_directory(&dir);
        assert_eq!(scan.themes.len(), 2, "{:?}", scan.skipped);
        assert!(scan.skipped.is_empty());
        let custom = &scan.themes[0];
        assert_eq!(custom.id, "q.dark");
        assert_eq!(custom.name, "Q Dark");
        assert_eq!(custom.format, ThemeFormat::QueryaCustom);
        assert!(custom.is_dark);
        let vscode = &scan.themes[1];
        // The VS Code id IS the file stem; the name is the JSON name.
        assert_eq!(vscode.id, "vscode");
        assert_eq!(vscode.name, "VS Code Theme");
        assert_eq!(vscode.format, ThemeFormat::Vscode);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_duplicate_id_skips_the_later_file() {
        // #2702: two files carrying one id — the first in filename order
        // wins deterministically, the rest skip with a reason.
        let dir = tmp_dir("dup-id");
        write_theme(
            &dir,
            "aaa.json",
            r#"{"schema":"querya.theme.v1","id":"q.dup","name":"First","type":"dark"}"#,
        );
        write_theme(
            &dir,
            "zzz.json",
            r#"{"schema":"querya.theme.v1","id":"q.dup","name":"Second","type":"light"}"#,
        );

        let scan = scan_directory(&dir);
        assert_eq!(scan.themes.len(), 1, "{:?}", scan.skipped);
        assert_eq!(scan.themes[0].file_name, "aaa.json");
        assert_eq!(scan.themes[0].name, "First");
        assert_eq!(scan.skipped.len(), 1);
        assert_eq!(scan.skipped[0].file, "zzz.json");
        assert!(scan.skipped[0].reason.contains("Duplicate theme id"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn every_drop_carries_its_reason() {
        let dir = tmp_dir("drops");
        // Missing required custom fields.
        write_theme(
            &dir,
            "no-id.json",
            r#"{"schema":"querya.theme.v1","name":"No Id","type":"dark"}"#,
        );
        // Invalid custom type.
        write_theme(
            &dir,
            "bad-type.json",
            r#"{"schema":"querya.theme.v1","id":"q.x","name":"X","type":"sepia"}"#,
        );
        // Broken JSON.
        write_theme(&dir, "broken.json", "{oops");
        // A JSON array root — not an object.
        write_theme(&dir, "array.json", "[1,2,3]");
        // Non-theme extension — ignored, not skipped.
        write_theme(&dir, "readme.md", "# hi");
        // Dot-file — ignored.
        write_theme(&dir, ".hidden.json", "{}");

        let scan = scan_directory(&dir);
        assert!(scan.themes.is_empty(), "{:?}", scan.themes);
        let reasons: Vec<(&str, &str)> = scan
            .skipped
            .iter()
            .map(|s| (s.file.as_str(), s.reason.as_str()))
            .collect();
        assert!(
            reasons
                .iter()
                .any(|(f, r)| *f == "no-id.json" && r.contains("Missing required custom theme fields")),
            "{reasons:?}"
        );
        assert!(
            reasons
                .iter()
                .any(|(f, r)| *f == "bad-type.json" && r.contains("Invalid custom theme type \"sepia\"")),
            "{reasons:?}"
        );
        assert!(
            reasons
                .iter()
                .any(|(f, r)| *f == "broken.json" && r.contains("Invalid JSON")),
            "{reasons:?}"
        );
        assert!(
            reasons
                .iter()
                .any(|(f, r)| *f == "array.json" && r.contains("not an object")),
            "{reasons:?}"
        );
        assert!(
            !reasons.iter().any(|(f, _)| *f == "readme.md" || *f == ".hidden.json"),
            "non-theme files are ignored, not dropped: {reasons:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_missing_directory_is_the_first_run() {
        let scan = scan_directory(Path::new("/nonexistent/querya-themes"));
        assert!(scan.themes.is_empty());
        assert!(scan.skipped.is_empty());
    }

    #[test]
    fn jsonc_files_scan_after_the_strip() {
        let dir = tmp_dir("jsonc");
        write_theme(
            &dir,
            "custom.jsonc",
            r#"{
  // a comment
  "schema": "querya.theme.v1",
  "id": "q.jsonc",
  "name": "JSONC Theme",
  "type": "light",
}"#,
        );
        let scan = scan_directory(&dir);
        assert_eq!(scan.themes.len(), 1, "{:?}", scan.skipped);
        assert_eq!(scan.themes[0].id, "q.jsonc");
        assert!(!scan.themes[0].is_dark);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_shipped_fixtures_scan_as_documented() {
        // The drift-checked fixtures are the scan contract's data (#2383):
        // 15 themes load, the missing-id fixture drops WITH its reason.
        // (dark_plus + its base are the #2386 include-chain fixtures —
        // the chain resolves in the TS parser; the scan only sees files.)
        let dir =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/themes");
        let scan = scan_directory(&dir);
        let loaded: Vec<(&str, bool)> = scan
            .themes
            .iter()
            .map(|t| (t.id.as_str(), t.is_dark))
            .collect();
        let ids: Vec<&str> = scan.themes.iter().map(|t| t.id.as_str()).collect();
        // The VS Code ids ARE the file stems; the custom ids are the
        // JSON `id` fields (the identity source is the FILE).
        for expected in [
            "cyberpunk-neon",
            "dark_subset",
            "light_subset",
            "one_dark",
            "dracula_tokens",
            "with_unknown_keys",
            "invalid-trailing-comma",
            "fixture-custom-dark",
            "fixture-custom-light",
            "fixture-custom-metadata",
            "fixture-custom-minimal",
            "fixture-custom-jsonc",
            "fixture-invalid-color",
            "dark_plus",
            "dark_plus_base",
        ] {
            assert!(ids.contains(&expected), "fixture {expected} is missing: {ids:?}");
        }
        assert_eq!(scan.themes.len(), 15, "{:?}", scan.skipped);
        // The canonical brightness rule (#2388) on the light fixtures.
        assert!(!loaded.iter().any(|(id, dark)| *id == "light_subset" && *dark));
        assert!(!loaded.iter().any(|(id, dark)| *id == "fixture-custom-light" && *dark));
        assert!(!loaded.iter().any(|(id, dark)| *id == "fixture-custom-jsonc" && *dark));
        assert!(loaded.iter().any(|(id, dark)| *id == "fixture-custom-dark" && *dark));
        // The one drop: the missing-id fixture, WITH its reason.
        assert_eq!(scan.skipped.len(), 1, "{:?}", scan.skipped);
        assert_eq!(scan.skipped[0].file, "querya_custom_invalid_missing_id.json");
        assert!(scan.skipped[0].reason.contains("Missing required custom theme fields"));
    }

    #[test]
    fn read_reports_a_missing_file_without_crashing() {
        // #2386 rides on this: a missing include is a per-entry skip
        // reason, never a panic.
        let err = read_theme_file("/nonexistent/querya-theme.json").unwrap_err();
        assert!(err.contains("theme file not found"), "{err}");

        let dir = tmp_dir("read");
        write_theme(&dir, "theme.json", r#"{"name":"R"}"#);
        let path = dir.join("theme.json");
        let raw = read_theme_file(path.to_str().unwrap()).expect("read");
        assert!(raw.contains("\"R\""));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_file_stem_strips_only_a_real_extension() {
        assert_eq!(file_stem("one_dark.json"), "one_dark");
        assert_eq!(file_stem("a.b.jsonc"), "a.b");
        assert_eq!(file_stem("noext"), "noext");
        assert_eq!(file_stem(".hidden"), ".hidden");
        assert_eq!(file_stem("dir/inside/theme.json"), "theme");
    }

    #[test]
    fn the_themes_dir_env_override_wins() {
        // The redirect knob the tests (and sandboxes) ride on.
        let dir = tmp_dir("env");
        // SAFETY-free single-threaded mutation would need a mutex; the
        // scan tests run in one process with parallel threads, so the
        // env is only read here through the same call the command uses.
        std::env::set_var("QUERYA_THEMES_DIR", dir.to_str().unwrap());
        assert_eq!(themes_directory(), Some(dir.clone()));
        std::env::remove_var("QUERYA_THEMES_DIR");
        std::fs::remove_dir_all(&dir).ok();
    }
}