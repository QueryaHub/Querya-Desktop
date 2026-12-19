//! Discovery: the installed-extension catalog (#2317) — Flutter culture:
//! `LocalExtensionRegistry` (folder scan + manifest model + silent drops
//! WITH a visible reason, #2305/M5).
//!
//! The identity source is `manifest.json` — never a folder name or a
//! hardcoded sidecar (M1). Two directories feed one scan:
//!
//! 1. the INSTALL directory (`~/.querya/extensions`, overridable with
//!    `QUERYA_EXTENSIONS_DIR` for tests and sandboxes);
//! 2. the DEV catalog (`apps/tauri/extensions` — the hello-panel sample's
//!    home). The sidecar binary keeps resolving through
//!    [`crate::extensions::paths::hello_panel_executable`] as the fallback;
//!    a manifest in the install directory with the same id SHADOWS the
//!    catalog copy (the installed version wins, like Flutter's install
//!    over the bundled sample).
//!
//! Every drop carries its reason — a vanished extension is diagnosable
//! instead of silent (M5).

use std::path::{Path, PathBuf};

use serde::Serialize;

use super::manifest::{
    ExtensionManifest, ManifestCommand, ManifestDriverContribution, KNOWN_TYPES,
};

/// One installed extension — the manifest IS the identity (M1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledExtension {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The extension's OWN version (distinct from the manifest format).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    /// The extension root — contains `manifest.json` and `main`.
    pub path: PathBuf,
    /// The resolved executable (`path` + manifest `main`), verified a
    /// file. A theme without `main` lands on the extension root — a
    /// PLACEHOLDER, not a spawn target; consumers gate on `spawns`.
    pub executable: PathBuf,
    /// Whether the extension ships a runnable entry point (#2376 review):
    /// `main` exists → the catalog is its SPAWN surface. A theme installs
    /// without one — the placeholder executable is not spawnable, and the
    /// consumers gate on this flag instead of re-checking the type.
    pub spawns: bool,
    /// `capabilities.sduiPanels` — the UI mounts panels for these.
    pub sdui_panels: bool,
    /// Palette contributions, validated by [`ExtensionManifest::parse`].
    pub commands: Vec<ManifestCommand>,
    /// The manifest's `type` — the wire text (`database_driver`,
    /// `script`, …). #2375: the driver session resolves extension
    /// drivers through it.
    #[serde(rename = "type")]
    pub ext_type: Option<String>,
    /// Contributed drivers (#2375) — a `database_driver` extension names
    /// the driver ids its binary serves.
    pub drivers: Vec<ManifestDriverContribution>,
    /// Which directory the extension came from — "install" or "catalog".
    pub source: Source,
}

/// The two scan roots (serialised as a plain string for the wire).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Install,
    Catalog,
}

/// One silent drop WITH its reason (M5): the UI lists these instead of
/// the extension mysteriously not being there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrySkip {
    /// The offending directory's name (never a full path — privacy and
    /// shorter wire payloads).
    pub dir: String,
    pub reason: String,
    pub source: Source,
}

/// The whole scan: what installed, what dropped and why, and the
/// NON-DROPPING complaints (#2376) — unknown manifest fields and missing
/// `type` surface as warnings in the same place the drops are visible,
/// never as silence.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryScan {
    pub installed: Vec<InstalledExtension>,
    pub skipped: Vec<RegistrySkip>,
    pub warnings: Vec<RegistrySkip>,
}

/// True when `main`'s own segments walk back out of (or land on) the
/// extension root: a `..` that pops the depth below zero, or a bare
/// `.`/`..` with no file inside. Windows prefixes fall through as
/// non-Normal and leave the depth at zero — rejected, like the root itself.
fn main_escapes_root(main: &Path) -> bool {
    let mut depth: i32 = 0;
    for comp in main.components() {
        match comp {
            std::path::Component::Normal(_) => depth += 1,
            std::path::Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return true;
                }
            }
            _ => {}
        }
    }
    depth == 0
}

/// Scan one directory for extensions. A missing directory is NOT an
/// error — it is the first run (or a portable install without one).
pub fn scan_directory(
    dir: &Path,
    source: Source,
    app_version: &str,
) -> (
    Vec<InstalledExtension>,
    Vec<RegistrySkip>,
    Vec<RegistrySkip>,
) {
    let mut installed = Vec::new();
    let mut skipped = Vec::new();
    let mut warnings = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return (installed, skipped, warnings),
    };
    // Collect first: the iterator borrows `dir`, the drop reasons borrow
    // entry names — keeping both alive across the loop is easier than
    // interleaving.
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            // Dot-folders are editor/OS residue (Flutter parity: the
            // registry skips them too).
            continue;
        }
        dirs.push((name, path));
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0)); // stable, readable order
    for (name, path) in dirs {
        let manifest_file = path.join("manifest.json");
        if !manifest_file.is_file() {
            skipped.push(RegistrySkip {
                dir: name,
                reason: "no manifest.json".to_owned(),
                source,
            });
            continue;
        }
        let raw = match std::fs::read_to_string(&manifest_file) {
            Ok(raw) => raw,
            Err(e) => {
                skipped.push(RegistrySkip {
                    dir: name,
                    reason: format!("manifest.json: {e}"),
                    source,
                });
                continue;
            }
        };
        let manifest = match ExtensionManifest::parse(&raw) {
            Ok(manifest) => manifest,
            Err(e) => {
                skipped.push(RegistrySkip {
                    dir: name,
                    reason: e,
                    source,
                });
                continue;
            }
        };
        // D7 parity: the engines range filters LOCAL side-loads the same
        // way the market reader filters installs — hidden WITH a reason.
        if let Err(e) = manifest.validate_engines(app_version) {
            skipped.push(RegistrySkip {
                dir: name,
                reason: e,
                source,
            });
            continue;
        }

        // #2376: the docs contract is the allowlist — unknown fields and
        // a missing/unknown `type` are warnings, visible where the drops
        // are visible, never silence.
        if !manifest.extra.is_empty() {
            warnings.push(RegistrySkip {
                dir: name.clone(),
                reason: format!(
                    "unknown manifest fields: {}",
                    manifest
                        .extra
                        .keys()
                        .map(String::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
                source,
            });
        }
        if let Some(caps) = &manifest.capabilities {
            if !caps.extra.is_empty() {
                let mut keys: Vec<&str> = caps.extra.keys().map(String::as_str).collect();
                keys.sort_unstable();
                warnings.push(RegistrySkip {
                    dir: name.clone(),
                    reason: format!("unknown capability flags: {}", keys.join(", ")),
                    source,
                });
            }
        }
        let ext_type = manifest.ext_type.as_deref();
        let is_theme = ext_type == Some("theme");
        match ext_type {
            None => warnings.push(RegistrySkip {
                dir: name.clone(),
                reason: "manifest declares no type — the documented vocabulary is database_driver, theme, script".to_owned(),
                source,
            }),
            Some(t) if !KNOWN_TYPES.contains(&t) => warnings.push(RegistrySkip {
                dir: name.clone(),
                reason: format!(
                    "unknown manifest type {t:?} — the documented vocabulary is database_driver, theme, script"
                ),
                source,
            }),
            _ => {}
        }

        let drivers = manifest
            .contributions
            .as_ref()
            .map(|c| c.drivers.clone())
            .unwrap_or_default();
        // #2376 defect visibility: a database_driver that names no driver
        // could never resolve through the driver session — a skip WITH a
        // reason, the same culture as every other drop (M5).
        if ext_type == Some("database_driver") && drivers.is_empty() {
            skipped.push(RegistrySkip {
                dir: name,
                reason:
                    "database_driver without contributions.drivers — the manifest names no driver"
                        .to_owned(),
                source,
            });
            continue;
        }

        // #2376 review: the sandbox policy gates the INSTALL (installer);
        // the catalog scan surfaces the violations as a warning — a
        // locally-dropped block the policy rejects stays visible where the
        // drops are visible, never silently honoured.
        if ext_type == Some("database_driver") {
            let violations = match &manifest.sandbox {
                Some(sandbox) => sandbox.policy_errors(),
                None => vec![
                    "no sandbox block — the policy requires one for database_driver installs"
                        .to_owned(),
                ],
            };
            if !violations.is_empty() {
                warnings.push(RegistrySkip {
                    dir: name.clone(),
                    reason: format!("sandbox policy: {}", violations.join("; ")),
                    source,
                });
            }
        }

        let main = manifest.main.clone().unwrap_or_default();
        let main = main.trim();
        // The docs contract: `main` is for drivers and scripts — a theme
        // ships no executable, so it installs without one (#2376).
        if main.is_empty() && !is_theme {
            skipped.push(RegistrySkip {
                dir: name,
                reason: "manifest declares no main entry point".to_owned(),
                source,
            });
            continue;
        }
        // Containment (#2374 review): `main` is manifest-controlled, and
        // the catalog is the SPAWN surface — a `main` that is absolute or
        // walks back out of the extension root would spawn outside it.
        // Lexical only (no symlink chase): the tree under the install root
        // is the author's own, and the installer's zip-slip guard already
        // contained the extracted archive at install time.
        if !main.is_empty() {
            let main_path = Path::new(main);
            // has_root, not is_absolute: windows root-relative mains
            // ("/bin/sh") replace the root on join — the escape too.
            if main_path.has_root() || main_escapes_root(main_path) {
                skipped.push(RegistrySkip {
                    dir: name,
                    reason: format!("main escapes the extension root: {main}"),
                    source,
                });
                continue;
            }
        }
        // A theme without a main lands on the extension root as its
        // executable placeholder — nothing spawns a theme (the card is
        // the manifest alone), and the file check only guards real mains.
        let executable = if main.is_empty() {
            path.clone()
        } else {
            path.join(main)
        };
        if !main.is_empty() && !executable.is_file() {
            skipped.push(RegistrySkip {
                dir: name,
                reason: format!("entry point not found: {main}"),
                source,
            });
            continue;
        }
        let sdui_panels = manifest
            .capabilities
            .as_ref()
            .is_some_and(|caps| caps.sdui_panels);
        let commands = manifest
            .contributions
            .as_ref()
            .map(|c| c.commands.clone())
            .unwrap_or_default();
        installed.push(InstalledExtension {
            id: manifest.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            publisher: manifest.publisher_or_author(),
            path,
            spawns: !main.is_empty(),
            executable,
            sdui_panels,
            commands,
            ext_type: manifest.ext_type.clone(),
            drivers,
            source,
        });
    }
    (installed, skipped, warnings)
}

/// The install directory: `QUERYA_EXTENSIONS_DIR` → portable
/// `{QueryaData}/extensions` (#2106, Flutter `ExtensionPaths` parity) →
/// `~/.querya/extensions`.
pub fn install_directory() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("QUERYA_EXTENSIONS_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Some(root) = crate::portable::resolve_portable_root() {
        return Some(root.join("extensions"));
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()?;
    Some(PathBuf::from(home).join(".querya").join("extensions"))
}

/// The dev catalog: `apps/tauri/extensions` beside the source tree.
/// Resolved from the current exe (dev builds and `cargo test`); absent in
/// a packaged app — the sidecar fallback covers that shape.
pub fn catalog_directory() -> Option<PathBuf> {
    // current_exe lives under <repo>/apps/tauri/src-tauri/target/… — the
    // ancestors walk finds the repo's apps/tauri/extensions. A packaged
    // app resolves to None: the sidecar fallback covers that shape.
    let exe = std::env::current_exe().ok()?;
    exe.ancestors().find_map(|p| {
        let candidate = p.join("apps").join("tauri").join("extensions");
        candidate.is_dir().then_some(candidate)
    })
}

/// #2724 #1: the scan cache. Every IPC caller (palette sync, extension-host
/// start, executable resolution, driver ensure_connected) re-ran the full
/// discovery — two `read_dir`s plus one manifest read+parse+validate per
/// extension — on EVERY call. The cache key is both directories' stamps
/// (path + mtime + the children's name/mtime list — [`DirStamp`]) plus the
/// app version the engines gate keys on: a repeat scan pays the stat round,
/// never the manifest parses, and an installer that creates/removes
/// extension directories invalidates through the directory's mtime AND the
/// child list (the child list is the reliable half on Windows, where the
/// root's mtime stayed put across a child creation).
#[derive(PartialEq)]
struct ScanKey {
    install: Option<DirStamp>,
    catalog: Option<DirStamp>,
    app_version: String,
}

/// One directory's cache stamp: its own mtime PLUS its direct children's
/// (name, mtime) list PLUS each child directory's `manifest.json` mtime as
/// a grandchild entry (`"<child>/manifest.json"`). The child list is what
/// makes invalidation reliable: the Windows runner never moved the install
/// root's mtime when a child directory appeared (the test waited 2 s across
/// 40 stats), and a new extension is exactly the event the cache must
/// notice. The grandchild stamps catch in-place manifest rewrites — a
/// content-only rewrite (editor save, `fs::write` truncate-in-place, git
/// checkout) moves the FILE's mtime but never the directory's, and no
/// mainstream FS bumps a directory mtime on a content write (#2745 #1).
/// Cost stays one `stat` per child plus one per manifest — the manifests'
/// read+parse+validate is what the cache eliminates.
type DirStamp = (PathBuf, std::time::SystemTime, Vec<(String, Option<std::time::SystemTime>)>);

fn dir_stamp(dir: Option<PathBuf>) -> Option<DirStamp> {
    let dir = dir?;
    // A missing directory stamps as UNIX_EPOCH: the first run caches the
    // "no directory" shape, and the installer creating it later changes
    // the stamp (a real mtime) instead of hitting the stale entry.
    let mtime = std::fs::metadata(&dir)
        .and_then(|m| m.modified())
        .unwrap_or(std::time::UNIX_EPOCH);
    let mut children: Vec<(String, Option<std::time::SystemTime>)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let child_mtime = entry.metadata().ok().and_then(|m| m.modified().ok());
            // Grandchild stamp (#2745 #1): only a present manifest.json —
            // a missing one adds no entry, so a LATER creation still
            // changes the key.
            // shortcut: stamps are FS mtimes (~1s tick) — two in-place
            // manifest rewrites inside one tick leave the cache stale;
            // fine for a registry cache, revisit with content hashes if
            // same-tick churn ever matters (#2776).
            if let Ok(m) = std::fs::metadata(dir.join(&name).join("manifest.json")) {
                if let Ok(t) = m.modified() {
                    children.push((format!("{name}/manifest.json"), Some(t)));
                }
            }
            children.push((name, child_mtime));
        }
        // read_dir's order is the FS's, not a contract — sort for a
        // stable key across calls.
        children.sort();
    }
    Some((dir, mtime, children))
}

static SCAN_CACHE: std::sync::LazyLock<std::sync::Mutex<Option<(ScanKey, RegistryScan)>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

/// The whole discovery (#2317): install directory FIRST, then the dev
/// catalog — an installed id shadows the catalog copy (the install wins).
/// Cached per (directory mtimes, app version) — #2724 #1.
pub fn scan(app_version: &str) -> RegistryScan {
    scan_cached(install_directory(), catalog_directory(), app_version)
}

/// The cached scan over explicit directories — the production entry point
/// resolves them from the env/exe ([`scan`]); the test passes its own temp
/// install dir, because `QUERYA_EXTENSIONS_DIR` is process-global and the
/// parallel tests that clobber it made the env-driven scan flaky on the
/// slower Windows CI runner.
fn scan_cached(
    install: Option<PathBuf>,
    catalog: Option<PathBuf>,
    app_version: &str,
) -> RegistryScan {
    let key = ScanKey {
        install: dir_stamp(install.clone()),
        catalog: dir_stamp(catalog.clone()),
        app_version: app_version.to_owned(),
    };
    if let Some((cached_key, cached)) =
        SCAN_CACHE.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
    {
        if *cached_key == key {
            return cached.clone();
        }
    }
    let scan = scan_uncached(install, catalog, app_version);
    *SCAN_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((key, scan.clone()));
    scan
}

fn scan_uncached(
    install: Option<PathBuf>,
    catalog: Option<PathBuf>,
    app_version: &str,
) -> RegistryScan {
    let mut scan = RegistryScan::default();
    let mut installed_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (dir, source) in [
        (install, Source::Install),
        (catalog, Source::Catalog),
    ] {
        let Some(dir) = dir else { continue };
        let (installed, skipped, warnings) = scan_directory(&dir, source, app_version);
        for ext in installed {
            if installed_ids.insert(ext.id.clone()) {
                scan.installed.push(ext);
            }
            // A shadowed catalog copy is not a defect — it is the
            // install taking over (no skip row: the UI shows one card).
        }
        scan.skipped.extend(skipped);
        scan.warnings.extend(warnings);
    }
    scan
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_manifest(dir: &Path, id: &str, extra: &str) {
        std::fs::create_dir_all(dir).expect("dir");
        std::fs::write(
            dir.join("manifest.json"),
            format!(
                r#"{{"manifestVersion":1,"id":"{id}","name":"{id}","version":"1.0.0","main":"querya-ext-{id}"{extra}}}"#
            ),
        )
        .expect("manifest");
        std::fs::write(dir.join(format!("querya-ext-{id}")), "x").expect("exe");
    }

    #[test]
    fn a_good_extension_installs() {
        let dir = std::env::temp_dir().join(format!("querya-registry-{}", std::process::id()));
        let ext = dir.join("good");
        write_manifest(&ext, "good", r#","capabilities":{"sduiPanels":true}"#);
        let (installed, skipped, _) =
            scan_directory(ext.parent().unwrap(), Source::Install, "0.1.0");
        assert_eq!(installed.len(), 1);
        assert_eq!(installed[0].id, "good");
        assert!(installed[0].sdui_panels);
        assert_eq!(installed[0].executable, ext.join("querya-ext-good"));
        assert!(skipped.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn every_drop_carries_its_reason() {
        // M5: no silent drops — each shape gets a diagnosable row.
        let dir =
            std::env::temp_dir().join(format!("querya-registry-drops-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        // No manifest.
        std::fs::create_dir_all(dir.join("nameless")).expect("dir");
        // Broken JSON.
        std::fs::create_dir_all(dir.join("broken")).expect("dir");
        std::fs::write(dir.join("broken").join("manifest.json"), "{oops").expect("json");
        // Wrong engines range.
        let old = dir.join("old-host");
        write_manifest(&old, "old", r#","engines":{"querya_desktop":">=99.0.0"}"#);
        // Missing entry point.
        std::fs::create_dir_all(dir.join("headless")).expect("dir");
        std::fs::write(
            dir.join("headless").join("manifest.json"),
            r#"{"manifestVersion":1,"id":"querya.headless","main":"querya-ext-headless"}"#,
        )
        .expect("manifest");
        // Dot-folder: ignored, not skipped.
        std::fs::create_dir_all(dir.join(".hidden")).expect("dir");

        let (installed, skipped, _) = scan_directory(&dir, Source::Install, "0.1.0");
        assert!(installed.is_empty());
        let reasons: Vec<(&str, String)> = skipped
            .iter()
            .map(|s| (s.dir.as_str(), s.reason.clone()))
            .collect();
        assert!(reasons.contains(&("nameless", "no manifest.json".to_owned())));
        assert!(reasons
            .iter()
            .any(|(d, r)| *d == "broken" && r.contains("manifest.json")));
        assert!(reasons
            .iter()
            .any(|(d, r)| *d == "old-host" && r.contains(">=99.0.0")));
        assert!(reasons.contains(&(
            "headless",
            "entry point not found: querya-ext-headless".to_owned()
        )));
        assert!(
            !reasons.iter().any(|(d, _)| *d == ".hidden"),
            "dot-folders are ignored"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_missing_directory_is_the_first_run() {
        let (installed, skipped, _) = scan_directory(
            Path::new("/nonexistent/querya-extensions"),
            Source::Install,
            "0.1.0",
        );
        assert!(installed.is_empty());
        assert!(skipped.is_empty());
    }

    #[test]
    fn the_install_shadows_the_catalog() {
        // Same id in both roots: the install wins, the catalog copy does
        // not double up (and is not a skip — one card in the UI).
        let root =
            std::env::temp_dir().join(format!("querya-registry-shadow-{}", std::process::id()));
        let install = root.join("install");
        let catalog = root.join("catalog");
        write_manifest(&install.join("x"), "x", "");
        write_manifest(&catalog.join("x"), "x", "");

        let mut scan = RegistryScan::default();
        let mut seen = std::collections::HashSet::new();
        for (dir, source) in [(&install, Source::Install), (&catalog, Source::Catalog)] {
            let (installed, _, _) = scan_directory(dir, source, "0.1.0");
            for ext in installed {
                if seen.insert(ext.id.clone()) {
                    scan.installed.push(ext);
                }
            }
        }
        assert_eq!(scan.installed.len(), 1);
        assert_eq!(scan.installed[0].source, Source::Install);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn the_dev_catalog_resolves_from_the_repo() {
        // cargo tests run inside the repo — the sample manifest must be
        // discoverable through the same scan (hello-panel, M1 done-when).
        let Some(catalog) = catalog_directory() else {
            panic!("the dev catalog resolved to nothing from a cargo test");
        };
        assert!(catalog.join("hello-panel").join("manifest.json").is_file());
        let (installed, skipped, _) =
            scan_directory(&catalog, Source::Catalog, env!("CARGO_PKG_VERSION"));
        let hello_installed = installed.iter().any(|e| e.id == "querya.hello-panel");
        let hello_skipped = skipped.iter().any(|s| s.dir == "hello-panel");
        // CI may run cargo test before the sidecar is built — then the
        // sample drops WITH its reason (M5) instead of silently vanishing.
        assert!(
            hello_installed || hello_skipped,
            "hello-panel is scanned through the registry path"
        );
        if let Some(hello) = installed.iter().find(|e| e.id == "querya.hello-panel") {
            assert!(hello.sdui_panels);
        }
    }

    /// #2376: the docs contract — `main` is for drivers and scripts; a
    /// THEME ships no executable, so it installs without one (the card
    /// is the manifest alone, and nothing spawns a theme).
    #[test]
    fn a_theme_installs_without_a_main() {
        let dir =
            std::env::temp_dir().join(format!("querya-registry-theme-{}", std::process::id()));
        let theme = dir.join("dark-theme");
        std::fs::create_dir_all(&theme).unwrap();
        std::fs::write(
            theme.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"querya.dark-theme","name":"Dark","version":"1.0.0","type":"theme"}"#,
        )
        .unwrap();

        let (installed, skipped, warnings) = scan_directory(&dir, Source::Install, "0.1.0");
        assert_eq!(installed.len(), 1, "{skipped:?}");
        assert_eq!(installed[0].id, "querya.dark-theme");
        // The placeholder lands on the extension root — no file check.
        assert_eq!(installed[0].executable, theme);
        assert!(skipped.is_empty());
        assert!(warnings.is_empty(), "theme is a known type: {warnings:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2376 defect visibility: a database_driver that names no driver
    /// could never resolve through the driver session — a skip WITH a
    /// reason (M5 culture), not a silent card.
    #[test]
    fn a_driver_without_contributed_drivers_is_skipped_with_a_reason() {
        let dir =
            std::env::temp_dir().join(format!("querya-registry-nodriver-{}", std::process::id()));
        let ext = dir.join("nameless-driver");
        write_manifest(&ext, "nameless", r#","type":"database_driver""#);

        let (installed, skipped, warnings) = scan_directory(&dir, Source::Install, "0.1.0");
        assert!(installed.is_empty());
        assert_eq!(skipped.len(), 1);
        assert!(
            skipped[0].reason.contains("names no driver"),
            "{:?}",
            skipped[0].reason
        );
        assert!(warnings.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2485: the dialect family rides the scan — a MySQL-family
    /// extension driver names `family` so the quoting axis (sqlIdent)
    /// can pick backticks; a driver that omits it parses as None (the
    /// driver id stays its own family).
    #[test]
    fn a_driver_family_is_parsed_from_the_manifest() {
        let dir = std::env::temp_dir().join(format!(
            "querya-registry-family-{}",
            std::process::id()
        ));
        write_manifest(
            &dir.join("tidb"),
            "querya.tidb",
            r#","type":"database_driver","contributions":{"drivers":[{"driverId":"tidb","family":"mysql"},{"driverId":"bare"}]}"#,
        );

        let (installed, _, _) = scan_directory(&dir, Source::Install, "0.1.0");
        assert_eq!(installed.len(), 1);
        let drivers = &installed[0].drivers;
        assert_eq!(drivers[0].driver_id, "tidb");
        assert_eq!(drivers[0].family.as_deref(), Some("mysql"));
        assert_eq!(drivers[1].family, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2376: the docs contract is the allowlist — unknown fields and a
    /// missing/unknown `type` are WARNINGS: the extension still installs
    /// (the complaint rides along), but nothing is silent.
    #[test]
    fn unknown_fields_and_types_warn_without_dropping() {
        let dir = std::env::temp_dir().join(format!("querya-registry-warn-{}", std::process::id()));
        // Unknown top-level field — installs, warns.
        let foobar = dir.join("foobar");
        write_manifest(&foobar, "foo.bar", r#","type":"script","futureField":42"#);
        // Unknown type — installs, warns.
        let widget = dir.join("widget");
        write_manifest(&widget, "q.widget", r#","type":"widget""#);
        // No type — installs, warns.
        let typeless = dir.join("typeless");
        write_manifest(&typeless, "q.typeless", "");

        let (installed, skipped, warnings) = scan_directory(&dir, Source::Install, "0.1.0");
        assert_eq!(installed.len(), 3, "{skipped:?}");
        assert!(skipped.is_empty());
        let reasons: Vec<&str> = warnings.iter().map(|w| w.reason.as_str()).collect();
        assert!(
            reasons
                .iter()
                .any(|r| r.contains("unknown manifest fields: futureField")),
            "{reasons:?}"
        );
        assert!(
            reasons
                .iter()
                .any(|r| r.contains(r#"unknown manifest type "widget""#)),
            "{reasons:?}"
        );
        assert!(
            reasons.iter().any(|r| r.contains("declares no type")),
            "{reasons:?}"
        );
        // Unknown capability flags warn the same way.
        let flaggy = dir.join("flaggy");
        write_manifest(
            &flaggy,
            "q.flaggy",
            r#","type":"script","capabilities":{"sduiPanels":true,"futureFlag":true}"#,
        );
        let (_installed, _skipped, warnings2) = scan_directory(&dir, Source::Install, "0.1.0");
        let all: Vec<&str> = warnings2.iter().map(|w| w.reason.as_str()).collect();
        assert!(
            all.iter()
                .any(|r| r.contains("unknown capability flags: futureFlag")),
            "{all:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2724 #1: the scan cache — a repeat scan is a cache hit (no re-read),
    /// and creating an extension directory moves the install directory's
    /// mtime, which invalidates it. The loop absorbs coarse timestamp
    /// granularity (a 1 s-resolution FS would otherwise flake).
    #[test]
    fn scan_is_cached_and_mtime_invalidated() {
        let dir =
            std::env::temp_dir().join(format!("querya-registry-cache-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // The explicit-directory entry (not `scan`): the env knob is
        // process-global and the parallel catalog/driver tests clobber it
        // — on the slower Windows runner the clobber outlasted the scan.
        // The cache key carries the directory PATH, so this test's entry
        // cannot collide with another test's.
        let scan_here = || scan_cached(Some(dir.clone()), None, "0.1.0");

        let first = scan_here();
        assert!(
            !first.installed.iter().any(|e| e.id == "late"),
            "the new extension is not there yet: {first:?}"
        );
        // A cached repeat: same shape, same result.
        let second = scan_here();
        assert_eq!(first, second);

        let ext = dir.join("late");
        write_manifest(&ext, "late", "");
        // The stamp moved — the child list gained "late" (deterministic)
        // AND the directory's mtime should have; the next scan must see it.
        // The retry loop only absorbs an FS that reports the new child with
        // a delay — the key's child list invalidates on the first call.
        for _ in 0..40 {
            if scan_here().installed.iter().any(|e| e.id == "late") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let found = scan_here();
        assert!(
            found.installed.iter().any(|e| e.id == "late"),
            "mtime invalidation must surface the new extension: {found:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2745 #1: an IN-PLACE manifest rewrite (editor save, git checkout —
    /// same path, new content) moves the file's mtime but never the
    /// directory's; the grandchild manifest stamp is what invalidates the
    /// cache. The mtime is pinned with `set_times` so a coarse-clock FS
    /// cannot report the pre-edit stamp and flake.
    #[test]
    fn an_in_place_manifest_rewrite_invalidates_the_cache() {
        let dir =
            std::env::temp_dir().join(format!("querya-registry-inplace-{}", std::process::id()));
        let ext = dir.join("edited");
        write_manifest(&ext, "edited", "");
        let scan_here = || scan_cached(Some(dir.clone()), None, "0.1.0");

        let first = scan_here();
        assert_eq!(first.installed.len(), 1, "{first:?}");
        assert_eq!(first.installed[0].name.as_deref(), Some("edited"));
        // A cached repeat, then the in-place edit: truncate-in-place write
        // (what fs::write does) — the directory's own mtime never moves.
        let repeat = scan_here();
        assert_eq!(first, repeat);

        std::fs::write(
            ext.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"edited","name":"Renamed","version":"1.0.0","main":"querya-ext-edited"}"#,
        )
        .unwrap();
        let manifest = std::fs::OpenOptions::new()
            .write(true)
            .open(ext.join("manifest.json"))
            .unwrap();
        let pinned = std::time::UNIX_EPOCH + std::time::Duration::from_secs(3600);
        manifest
            .set_times(std::fs::FileTimes::new().set_modified(pinned))
            .unwrap();

        let after = scan_here();
        assert_eq!(
            after.installed.len(),
            1,
            "the rewrite must not drop the extension: {after:?}"
        );
        assert_eq!(
            after.installed[0].name.as_deref(),
            Some("Renamed"),
            "the in-place manifest edit must invalidate the cache: {after:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2374 review: `main` is manifest-controlled and the catalog is the
    /// SPAWN surface — an absolute path or a `..` walk-out may not leave
    /// the extension root, and every drop carries its reason (M5 parity).
    #[test]
    fn an_absolute_or_escaping_main_is_skipped_with_a_reason() {
        let dir =
            std::env::temp_dir().join(format!("querya-registry-contain-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // Absolute main — the file exists (/bin/sh); containment is the gate.
        let abs = dir.join("abs");
        std::fs::create_dir_all(&abs).unwrap();
        std::fs::write(
            abs.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"q.abs","name":"Abs","version":"1.0.0","main":"/bin/sh"}"#,
        )
        .unwrap();
        // `..` walks out of the root — the target file exists beside it.
        let esc = dir.join("esc");
        std::fs::create_dir_all(&esc).unwrap();
        std::fs::write(
            esc.join("manifest.json"),
            r#"{"manifestVersion":1,"id":"q.esc","name":"Esc","version":"1.0.0","main":"../querya-ext-outside"}"#,
        )
        .unwrap();
        std::fs::write(dir.join("querya-ext-outside"), "x").unwrap();

        let (installed, skipped, _) = scan_directory(&dir, Source::Install, "0.1.0");
        assert!(
            installed.is_empty(),
            "neither escape installs: {installed:?}"
        );
        assert_eq!(skipped.len(), 2);
        assert!(
            skipped
                .iter()
                .all(|s| s.reason.contains("escapes the extension root")),
            "every drop carries the containment reason: {skipped:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
