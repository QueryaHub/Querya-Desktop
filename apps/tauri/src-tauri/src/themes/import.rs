//! The copy/import side (#2387) — Flutter culture: `ThemeImportService`'s
//! slug rules + `ThemeRegistryService.importThemeFile` (content-hash
//! dedupe, id-collision suffixes with the custom-id rewrite). The theme
//! lands in the THEMES dir as a flat `<slug>.<ext>` file — the flat shape
//! is the documented Tauri deviation (Flutter wraps imports in extension
//! folders; the Tauri themes dir is the theme home, #2387).

use std::path::Path;

use serde_json::Value;

use super::registry::{content_hash, inspect, themes_directory, ThemeEntry, ThemeFormat};

/// Lowercase slug for VS Code theme names (Flutter `slugifyThemeName`):
/// `[^a-z0-9]+` → `-`, runs collapsed, edges trimmed; empty → `vscode-theme`.
pub fn slugify_theme_name(name: &str) -> String {
    collapse(&name.to_lowercase(), false).unwrap_or_else(|| "vscode-theme".to_owned())
}

/// Safe basename for theme files (Flutter `safeThemeFileBase`): the slug
/// rule PLUS dots (ids carry them); empty → `theme`.
pub fn safe_theme_file_base(value: &str) -> String {
    collapse(&value.to_lowercase(), true).unwrap_or_else(|| "theme".to_owned())
}

fn collapse(lowered: &str, keep_dots: bool) -> Option<String> {
    let mut out = String::with_capacity(lowered.len());
    let mut dash = false;
    for ch in lowered.chars() {
        let ok = ch.is_ascii_lowercase() || ch.is_ascii_digit() || (keep_dots && ch == '.');
        if ok {
            out.push(ch);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// True when the root carries a VS Code `colors` object with at least one
/// string entry (the TS parser keeps only string values — a colors block
/// of non-strings reads as empty).
fn has_vscode_colors(root: &Value) -> bool {
    root.get("colors")
        .and_then(Value::as_object)
        .is_some_and(|colors| colors.values().any(Value::is_string))
}

/// Rewrite a custom theme's `id` (the collision suffix, Flutter
/// `_rewriteCustomThemeId` parity): the decoded root with the new id,
/// pretty-printed — 2-space indent like `JsonEncoder.withIndent('  ')`.
fn rewrite_custom_theme_id(raw: &str, new_id: &str) -> String {
    let mut value = match super::registry::decode_root(raw) {
        Ok(v) => v,
        Err(_) => return raw.to_owned(),
    };
    if let Some(obj) = value.as_object_mut() {
        obj.insert("id".to_owned(), Value::String(new_id.to_owned()));
    }
    serde_json::to_string_pretty(&value).unwrap_or_else(|_| raw.to_owned())
}

/// The copy gate: raw bytes → one theme file in `root`.
///
/// 1. the scan gate (broken file → the same skip reasons as the list);
/// 2. a VS Code file must carry a `colors` section (the import contract);
/// 3. content-hash dedupe — an identical file already in the directory IS
///    the import (no second copy);
/// 4. a custom-theme id collision gets a `-2`/`-3` suffix and the content
///    id is rewritten with it (Flutter parity);
/// 5. the file name is the slug of the id (custom) or the display name
///    (VS Code), keeping the source extension (`.jsonc` stays `.jsonc`).
///
/// `source_file_name` (with extension) backs the VS Code name/id fallback
/// and the extension choice.
pub fn import_theme_bytes(
    root: &Path,
    bytes: &[u8],
    source_file_name: Option<&str>,
) -> Result<ThemeEntry, String> {
    let raw = String::from_utf8(bytes.to_vec())
        .map_err(|e| format!("theme file is not UTF-8: {e}"))?;
    let source_name = source_file_name.unwrap_or("theme.json");

    let scanned = inspect(&raw, source_name)?;
    let root_value = super::registry::decode_root(&raw)?;
    if scanned.format == ThemeFormat::Vscode && !has_vscode_colors(&root_value) {
        return Err("Theme file has no \"colors\" section to import.".to_owned());
    }

    std::fs::create_dir_all(root)
        .map_err(|e| format!("{}: {e}", root.display()))?;
    let existing = super::registry::scan_directory(root);

    // Content-hash dedupe on the RAW source: the identical file is already
    // installed. The collision path below re-checks on the FINAL content —
    // a colliding custom import lands REWRITTEN, so the raw hash alone
    // never matches (#2701).
    let hash = content_hash(&raw);
    if let Some(entry) = existing.themes.iter().find(|t| t.content_hash == hash) {
        return Ok(entry.clone());
    }

    // The id-collision suffix (custom themes only — a VS Code id IS the
    // file stem, covered by the file-name collision loop below).
    let mut content = raw.clone();
    let mut scanned = scanned;
    if scanned.format == ThemeFormat::QueryaCustom {
        // #2724 #10: one borrowed id index answers the collision walk —
        // the old shape re-scanned the catalog per `-N` suffix. The entry
        // keeps the FIRST duplicate id, the old `.iter().find` shape's
        // winner; a HashMap collect() would keep the last (#2745 #5).
        let by_id: std::collections::HashMap<&str, &ThemeEntry> =
            existing.themes.iter().fold(
                std::collections::HashMap::new(),
                |mut m, t| {
                    m.entry(t.id.as_str()).or_insert(t);
                    m
                },
            );
        let logical_id = scanned.id.clone();
        let mut candidate = logical_id.clone();
        let mut suffix = 2;
        while let Some(taken) = by_id.get(candidate.as_str()).copied() {
            // The id is taken — but if the file under it is already the
            // rewrite of THIS source, it IS the import: dedupe onto it
            // instead of proliferating `-3`, `-4`… files (#2701).
            if taken.content_hash == content_hash(&rewrite_custom_theme_id(&raw, &candidate)) {
                return Ok(taken.clone());
            }
            candidate = format!("{logical_id}-{suffix}");
            suffix += 1;
        }
        if candidate != logical_id {
            content = rewrite_custom_theme_id(&raw, &candidate);
            scanned.id = candidate;
        }
    }

    // The target file name: the slug, then the collision loop.
    let ext = Path::new(source_name)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| e.eq_ignore_ascii_case("json") || e.eq_ignore_ascii_case("jsonc"))
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_else(|| "json".to_owned());
    let base = match scanned.format {
        ThemeFormat::QueryaCustom => safe_theme_file_base(&scanned.id),
        ThemeFormat::Vscode => slugify_theme_name(&scanned.name),
    };
    // The scan gate ignores dot-files — a landed name that STARTS with a
    // dot (an id like `.dotted`) would be invisible to its own catalog,
    // so the leading dots are trimmed and the empty residue falls back
    // to the slug vocabulary's default.
    let base = base.trim_start_matches('.');
    let base = if base.is_empty() { "theme" } else { base };
    let mut file_name = format!("{base}.{ext}");
    let mut counter = 2;
    while root.join(&file_name).exists() {
        file_name = format!("{base}-{counter}.{ext}");
        counter += 1;
    }

    std::fs::write(root.join(&file_name), content)
        .map_err(|e| format!("{}: {e}", root.join(&file_name).display()))?;
    // Re-inspect what LANDED — the returned entry always describes the
    // file on disk (the id rewrite and the hash reflect it).
    let dest = root.join(&file_name);
    let landed = super::registry::inspect_file(&dest).map_err(|e| {
        let _ = std::fs::remove_file(&dest);
        format!("{}: {e}", dest.display())
    })?;
    Ok(ThemeEntry {
        id: landed.id,
        name: landed.name,
        format: landed.format,
        is_dark: landed.is_dark,
        content_hash: landed.content_hash,
        file_name: file_name.clone(),
        path: dest,
    })
}

/// The import into the app's themes directory — the command's one-liner
/// when the root comes from [`themes_directory`].
pub fn import_theme_file(
    source: &Path,
    source_file_name: Option<&str>,
) -> Result<ThemeEntry, String> {
    let root = themes_directory()
        .ok_or_else(|| "no themes directory (HOME and USERPROFILE are unset)".to_owned())?;
    if !source.is_file() {
        return Err(format!("theme file not found: {}", source.display()));
    }
    let bytes =
        std::fs::read(source).map_err(|e| format!("{}: {e}", source.display()))?;
    import_theme_bytes(&root, &bytes, source_file_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "querya-themes-import-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("dir");
        dir
    }

    const CUSTOM: &str =
        r#"{"schema":"querya.theme.v1","id":"q.dark","name":"Q Dark","type":"dark"}"#;
    const VSCODE: &str =
        r##"{"name":"My Theme","type":"dark","colors":{"editor.background":"#000"}}"##;

    #[test]
    fn the_slug_rules_match_the_flutter_service() {
        assert_eq!(slugify_theme_name("My Fancy Theme"), "my-fancy-theme");
        assert_eq!(slugify_theme_name("  "), "vscode-theme");
        assert_eq!(slugify_theme_name("АбвГ"), "vscode-theme");
        assert_eq!(safe_theme_file_base("q.dark"), "q.dark");
        assert_eq!(safe_theme_file_base("Q Dark!!"), "q-dark");
        assert_eq!(safe_theme_file_base("---"), "theme");
        // Runs collapse; leading dashes are trimmed, not kept.
        assert_eq!(slugify_theme_name("a___b"), "a-b");
    }

    #[test]
    fn a_custom_theme_copies_under_its_safe_id() {
        let dir = tmp_dir("custom");
        let entry = import_theme_bytes(&dir, CUSTOM.as_bytes(), Some("picked.json"))
            .expect("import");
        assert_eq!(entry.file_name, "q.dark.json");
        assert_eq!(entry.id, "q.dark");
        assert!(dir.join("q.dark.json").is_file());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_vscode_theme_copies_under_its_slugged_name() {
        let dir = tmp_dir("vscode");
        let entry = import_theme_bytes(&dir, VSCODE.as_bytes(), Some("My Theme.json"))
            .expect("import");
        assert_eq!(entry.file_name, "my-theme.json");
        assert_eq!(entry.name, "My Theme");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_jsonc_source_keeps_its_extension() {
        // The name drives the slug (Flutter parity); the SOURCE only
        // contributes the extension and the stem fallback.
        let dir = tmp_dir("jsonc");
        let entry =
            import_theme_bytes(&dir, VSCODE.as_bytes(), Some("t.jsonc")).expect("import");
        assert_eq!(entry.file_name, "my-theme.jsonc");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_content_hash_dedupes_the_import() {
        let dir = tmp_dir("dedupe");
        let first = import_theme_bytes(&dir, CUSTOM.as_bytes(), Some("a.json")).expect("1st");
        let second = import_theme_bytes(&dir, CUSTOM.as_bytes(), Some("b.json")).expect("2nd");
        // The identical content is the SAME entry — no second file.
        assert_eq!(first.path, second.path);
        assert_eq!(first.file_name, "q.dark.json");
        let files: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(files, vec!["q.dark.json".to_owned()]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_id_collision_gets_a_numeric_suffix_and_the_rewrite() {
        let dir = tmp_dir("collision");
        let first = import_theme_bytes(&dir, CUSTOM.as_bytes(), Some("a.json")).expect("1st");
        assert_eq!(first.file_name, "q.dark.json");
        // Same id, different content → the suffix + the rewritten id.
        let other = CUSTOM.replacen("\"Q Dark\"", "\"Q Dark Two\"", 1);
        let second = import_theme_bytes(&dir, other.as_bytes(), Some("b.json")).expect("2nd");
        assert_eq!(second.id, "q.dark-2");
        assert_eq!(second.file_name, "q.dark-2.json");
        let landed = std::fs::read_to_string(dir.join("q.dark-2.json")).unwrap();
        assert!(landed.contains("\"q.dark-2\""), "the id is rewritten: {landed}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_re_import_of_a_colliding_source_dedupes_onto_the_rewrite() {
        // The colliding source lands REWRITTEN (suffix id + pretty-print),
        // so its raw hash never matches a landed file — re-importing the
        // SAME source must dedupe onto the rewrite, not add `-3`, `-4`…
        // files (#2701: save→load round-trip idempotence).
        let dir = tmp_dir("recollision");
        let first = import_theme_bytes(&dir, CUSTOM.as_bytes(), Some("a.json")).expect("1st");
        assert_eq!(first.file_name, "q.dark.json");
        let other = CUSTOM.replacen("\"Q Dark\"", "\"Q Dark Two\"", 1);
        let second = import_theme_bytes(&dir, other.as_bytes(), Some("b.json")).expect("2nd");
        assert_eq!(second.id, "q.dark-2");
        let third = import_theme_bytes(&dir, other.as_bytes(), Some("b.json")).expect("3rd");
        assert_eq!(third.path, second.path, "re-import dedupes onto the rewrite");
        assert_eq!(third.file_name, "q.dark-2.json");
        let files: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(files.len(), 2, "no -3 file: {files:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_file_name_collision_gets_a_numeric_suffix() {
        let dir = tmp_dir("name-collision");
        // Two DIFFERENT vscode themes whose slugs collide (names differ,
        // files land on the same slug).
        let one = r#"{"name":"Same Name","colors":{"a":"1"}}"#;
        let two = r#"{"name":"Same Name","colors":{"b":"2"}}"#;
        let first = import_theme_bytes(&dir, one.as_bytes(), Some("x.json")).expect("1st");
        let second = import_theme_bytes(&dir, two.as_bytes(), Some("y.json")).expect("2nd");
        assert_eq!(first.file_name, "same-name.json");
        assert_eq!(second.file_name, "same-name-2.json");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_broken_file_fails_with_the_scan_reason() {
        let dir = tmp_dir("broken");
        let err = import_theme_bytes(&dir, b"{oops", Some("bad.json")).unwrap_err();
        assert!(err.contains("Invalid JSON"), "{err}");
        let err = import_theme_bytes(&dir, b"[]", Some("arr.json")).unwrap_err();
        assert!(err.contains("Invalid JSON"), "{err}");
        let err = import_theme_bytes(&dir, b"\xff\xfe", Some("bin.json")).unwrap_err();
        assert!(err.contains("not UTF-8"), "{err}");
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none(), "nothing written");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_vscode_theme_without_colors_is_refused() {
        let dir = tmp_dir("no-colors");
        let no_colors = r#"{"name":"Tokens Only","tokenColors":[]}"#;
        let err = import_theme_bytes(&dir, no_colors.as_bytes(), Some("t.json")).unwrap_err();
        assert!(err.contains("no \"colors\" section"), "{err}");
        // An empty colors object reads as missing (the TS parser keeps no
        // entries), and non-string values don't count either.
        let empty = r#"{"name":"E","colors":{}}"#;
        assert!(import_theme_bytes(&dir, empty.as_bytes(), Some("e.json")).is_err());
        let non_string = r#"{"name":"N","colors":{"a":42}}"#;
        assert!(import_theme_bytes(&dir, non_string.as_bytes(), Some("n.json")).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_dot_prefix_id_lands_where_the_scan_sees_it() {
        // The scan gate ignores dot-files — a landed name starting with
        // a dot would be invisible to its own catalog, so the leading
        // dots are trimmed (and the all-dots residue falls back).
        let dir = tmp_dir("dot-prefix");
        let dotted = r#"{"schema":"querya.theme.v1","id":".dotted","name":"Dotted","type":"dark"}"#;
        let entry = import_theme_bytes(&dir, dotted.as_bytes(), Some("a.json")).expect("import");
        assert_eq!(entry.file_name, "dotted.json");
        let all_dots =
            r#"{"schema":"querya.theme.v1","id":"...","name":"All dots","type":"dark"}"#;
        let entry2 =
            import_theme_bytes(&dir, all_dots.as_bytes(), Some("b.json")).expect("import2");
        assert_eq!(entry2.file_name, "theme.json");
        // Both landed files are visible to the scan gate.
        let scan = super::super::registry::scan_directory(&dir);
        assert_eq!(scan.themes.len(), 2, "{:?}", scan.skipped);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_import_creates_a_missing_directory() {
        let dir = tmp_dir("create").join("nested").join("themes");
        let entry = import_theme_bytes(&dir, CUSTOM.as_bytes(), Some("a.json")).expect("import");
        assert!(entry.path.is_file());
        std::fs::remove_dir_all(tmp_dir("create")).ok();
    }
}