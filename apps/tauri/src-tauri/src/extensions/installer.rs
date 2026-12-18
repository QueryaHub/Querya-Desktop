//! The installer (#2318) — Flutter culture: `LocalExtensionInstaller` +
//! the UI-EXT-4 flow (progress, sha256 fail-closed, staging → swap →
//! rollback). `manifest.json` inside the archive IS the identity; the
//! install lands in the registry's install directory, so discovery
//! (#2317) picks it up with no extra bookkeeping.
//!
//! Swap semantics mirror Flutter (#1562/#891): a failed install or
//! upgrade leaves the working version in place — the old directory moves
//! aside to `.<id>.backup`, the staging directory is renamed in, and a
//! backup left by a CRASHED swap is restored rather than deleted.

use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};
use zip::ZipArchive;

use super::manifest::ExtensionManifest;
use super::registry::{InstalledExtension, Source};

/// The progress callback shape (UI-EXT-4 phases) — a type alias because
/// the trait object plus its Sync bound is genuinely complex (#2318).
pub type ProgressCb<'a> = &'a (dyn Fn(&str, f64) + Sync);

/// Entry-count cap (a zip bomb's first wall).
const MAX_ENTRIES: usize = 512;
/// Per-file uncompressed cap.
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Total uncompressed cap.
const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

/// One entry of the archive, already read and guarded.
struct ArchiveEntry {
    /// The path INSIDE the extension root (common prefix stripped).
    path: PathBuf,
    bytes: Vec<u8>,
}

/// Read the archive's manifest WITHOUT installing (the command peeks the
/// id first so live sessions can be stopped before the swap — a running
/// child holds the executable open on Windows, #891).
pub fn peek_manifest(archive: &Path) -> Result<ExtensionManifest, String> {
    let entries = read_archive(archive)?;
    parse_manifest(&entries)
}

fn read_archive(archive: &Path) -> Result<Vec<ArchiveEntry>, String> {
    let file =
        fs::File::open(archive).map_err(|e| format!("archive not found or unreadable: {e}"))?;
    let mut zip =
        ZipArchive::new(file).map_err(|e| format!("archive is not a readable zip: {e}"))?;
    if zip.len() > MAX_ENTRIES {
        return Err(format!(
            "archive holds {} entries (max {MAX_ENTRIES})",
            zip.len()
        ));
    }
    let mut entries = Vec::with_capacity(zip.len());
    let mut total: u64 = 0;
    for i in 0..zip.len() {
        let mut member = zip
            .by_index(i)
            .map_err(|e| format!("archive entry {i}: {e}"))?;
        if member.is_dir() {
            continue;
        }
        // The zip-slip guard: every entry stays under the root — no "..",
        // no absolute path, no drive letter.
        let Some(enclosed) = member.enclosed_name() else {
            return Err(format!("archive entry {i}: unsafe path"));
        };
        let size = member.size();
        let bytes = read_capped(&mut member, size, i)?;
        total += bytes.len() as u64;
        if total > MAX_TOTAL_BYTES {
            return Err(format!(
                "archive expands past {MAX_TOTAL_BYTES} bytes — zip bomb?"
            ));
        }
        entries.push(ArchiveEntry {
            path: enclosed.to_path_buf(),
            bytes,
        });
    }
    if entries.is_empty() {
        return Err("archive is empty".to_owned());
    }
    // Strip the common root prefix: marketplaces ship `<id>-<version>/…`
    // folders (Flutter's _commonRootPrefix parity).
    let prefix = common_root_prefix(&entries);
    if !prefix.as_os_str().is_empty() {
        for entry in &mut entries {
            let stripped = entry.path.strip_prefix(&prefix).unwrap_or(&entry.path);
            entry.path = stripped.to_path_buf();
        }
    }
    Ok(entries)
}

fn read_capped<R: std::io::Read>(
    member: &mut R,
    size: u64,
    index: usize,
) -> Result<Vec<u8>, String> {
    if size > MAX_FILE_BYTES {
        return Err(format!(
            "archive entry {index} expands to {size} bytes (max {MAX_FILE_BYTES})"
        ));
    }
    // The cap bounds the READ, not just the header: a lying zip can claim
    // a small size and stream more (#2318 review).
    let mut buf = Vec::with_capacity(size.min(64 * 1024) as usize);
    member
        .by_ref()
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("archive entry {index}: {e}"))?;
    if buf.len() as u64 > MAX_FILE_BYTES {
        return Err(format!(
            "archive entry {index} expands past {MAX_FILE_BYTES} bytes — zip bomb?"
        ));
    }
    Ok(buf)
}

fn common_root_prefix(entries: &[ArchiveEntry]) -> PathBuf {
    let mut prefix: Option<PathBuf> = None;
    for entry in entries {
        let first = match entry.path.components().next() {
            Some(Component::Normal(name)) => PathBuf::from(name),
            _ => return PathBuf::new(),
        };
        // Only a folder-like prefix counts: an entry that IS a file at the
        // root stops the strip.
        let folder_like = entry.path.components().count() > 1;
        match &prefix {
            None => {
                if folder_like {
                    prefix = Some(first);
                }
            }
            Some(p) if *p == first => {}
            Some(_) => return PathBuf::new(),
        }
    }
    prefix.unwrap_or_default()
}

fn parse_manifest(entries: &[ArchiveEntry]) -> Result<ExtensionManifest, String> {
    let manifest_entry = entries
        .iter()
        .find(|e| e.path == Path::new("manifest.json"))
        .ok_or_else(|| "archive does not contain manifest.json".to_owned())?;
    let raw = String::from_utf8(manifest_entry.bytes.clone())
        .map_err(|e| format!("manifest.json is not UTF-8: {e}"))?;
    ExtensionManifest::parse(&raw)
}

/// Lowercase hex SHA-256 of a file (streamed — no full buffer).
pub fn sha256_hex_file(path: &Path) -> Result<String, String> {
    let file = fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut reader = std::io::BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut buf)
            .map_err(|e| format!("{}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(hex(&hasher.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Install one archive into `root`. `expected_sha256` is fail-closed when
/// the caller knows it (the marketplace index always does). Progress
/// callbacks ride the UI-EXT-4 phases.
pub fn install_archive(
    archive: &Path,
    expected_sha256: Option<&str>,
    root: &Path,
    app_version: &str,
    on_progress: Option<ProgressCb<'_>>,
) -> Result<InstalledExtension, String> {
    report(on_progress, "verify", 0.1);
    if let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        let actual = sha256_hex_file(archive)?;
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(format!(
                "SHA256 checksum mismatch for {}. Expected: {expected}, \
                 Actual: {actual}. Installation aborted.",
                archive.display()
            ));
        }
    }

    report(on_progress, "extract", 0.25);
    let entries = read_archive(archive)?;
    let manifest = parse_manifest(&entries)?;
    manifest.validate_engines(app_version)?;

    // #2376: the sandbox policy gates the install (docs contract) — a
    // database_driver without a sandbox block, or with one the policy
    // rejects, is a Preview listing: recognized, reported, not installed.
    if manifest.ext_type.as_deref() == Some("database_driver") {
        // #2376 review: install success implies catalog visibility — the
        // scan skips a driverless database_driver with a reason, so the
        // install refuses it with the same one (a driverless driver could
        // never resolve through the driver session).
        let drivers = manifest
            .contributions
            .as_ref()
            .map(|c| c.drivers.len())
            .unwrap_or(0);
        if drivers == 0 {
            return Err(format!(
                "{}: database_driver without contributions.drivers — the manifest names no driver",
                manifest.id
            ));
        }
        let violations = match &manifest.sandbox {
            Some(sandbox) => sandbox.policy_errors(),
            None => vec![
                "the sandbox policy requires a sandbox block for database_driver installs"
                    .to_owned(),
            ],
        };
        if !violations.is_empty() {
            return Err(format!(
                "sandbox policy for {}: {}",
                manifest.id,
                violations.join("; ")
            ));
        }
    }

    // The id becomes a path exactly once — validated above (#2318 review).
    let ext_dir = install_dir_for(root, &manifest.id)?;
    // Staging/backup names derive from the hash ALONE: two ids that share
    // a first segment can never collide on the dot-folders.
    let id_hash = id_hash(&manifest.id);
    let staging = root.join(format!(".{id_hash}.installing"));
    let backup = root.join(format!(".{id_hash}.backup"));
    // The id can contain dots and slashes-shaped ids are rejected: the
    // directory is `<root>/<id>` exactly (Flutter ExtensionPaths parity),
    // and `id_hash` keeps the staging names collision-free.
    fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;

    // A backup left by a CRASHED swap is the last good install: put it
    // back rather than letting this attempt delete it (Flutter parity).
    if backup.exists() {
        if ext_dir.exists() {
            remove_dir_all_recursive(&backup)?;
        } else {
            rename(&backup, &ext_dir)?;
        }
    }
    if staging.exists() {
        remove_dir_all_recursive(&staging)?;
    }
    fs::create_dir_all(&staging).map_err(|e| format!("{}: {e}", staging.display()))?;

    let mut total: u64 = 0;
    for (i, entry) in entries.iter().enumerate() {
        let target = staging.join(&entry.path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
        }
        fs::write(&target, &entry.bytes).map_err(|e| format!("{}: {e}", target.display()))?;
        total += entry.bytes.len() as u64;
        if i % 16 == 0 {
            let fraction = 0.25 + 0.6 * (total as f64 / MAX_TOTAL_BYTES as f64);
            report(on_progress, "extract", fraction.min(0.85));
        }
    }
    report(on_progress, "extract", 0.85);

    // The manifest's entry point must exist and run (ensureDriverExecutables
    // parity): fail before the swap, not at first spawn.
    let main = manifest.main.as_deref().unwrap_or("").trim();
    // The docs contract (#2376): `main` is for drivers and scripts — a
    // theme ships no executable. The marketplace path installs a theme
    // exactly like the registry scan does: no main check, the extension
    // root as the placeholder executable, `spawns: false`.
    let is_theme = manifest.ext_type.as_deref() == Some("theme");
    if main.is_empty() && !is_theme {
        remove_dir_all_recursive(&staging).ok();
        return Err("manifest declares no main entry point".to_owned());
    }
    // The executable resolves and gets its mode ONLY when a main exists —
    // a theme's placeholder is the extension root itself (spawns: false,
    // and the InstalledExtension literal derives the same placeholder).
    if !main.is_empty() {
        if let Err(e) = validate_main(main) {
            remove_dir_all_recursive(&staging).ok();
            return Err(e);
        }
        let exe = staging.join(main);
        if !exe.is_file() {
            remove_dir_all_recursive(&staging).ok();
            return Err(format!("entry point not found in archive: {main}"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("{}: {e}", exe.display()))?;
        }
    }

    // The swap: old dir aside → staging in → rollback on failure.
    let had_previous = ext_dir.exists();
    if had_previous {
        if backup.exists() {
            remove_dir_all_recursive(&backup)?;
        }
        rename(&ext_dir, &backup)?;
    }
    if let Err(e) = rename(&staging, &ext_dir) {
        if had_previous && !ext_dir.exists() {
            rename(&backup, &ext_dir).ok();
        }
        return Err(e);
    }
    if had_previous {
        remove_dir_all_recursive(&backup).ok();
    }

    report(on_progress, "register", 0.95);
    Ok(InstalledExtension {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        version: manifest.version.clone(),
        publisher: manifest.publisher_or_author(),
        path: ext_dir.clone(),
        spawns: !main.is_empty(),
        // A theme's placeholder lands on the installed root — the same
        // shape the registry scan produces (#2376 review).
        executable: if main.is_empty() {
            ext_dir.clone()
        } else {
            ext_dir.join(main)
        },
        sdui_panels: manifest
            .capabilities
            .as_ref()
            .is_some_and(|caps| caps.sdui_panels),
        commands: manifest
            .contributions
            .as_ref()
            .map(|c| c.commands.clone())
            .unwrap_or_default(),
        ext_type: manifest.ext_type.clone(),
        drivers: manifest
            .contributions
            .as_ref()
            .map(|c| c.drivers.clone())
            .unwrap_or_default(),
        source: Source::Install,
    })
}

/// `<root>/<id>` — the id is the directory name verbatim (Flutter
/// ExtensionPaths.extensionDirectory parity). A traversal-shaped id
/// (`a/../b`, `..`, an absolute path) is rejected HERE, the one place
/// the id becomes a path (#2318 review): a single Normal segment only.
fn install_dir_for(root: &Path, id: &str) -> Result<PathBuf, String> {
    let id = id.trim_matches('/');
    // Validation rides the SAME component machinery as validate_main
    // (#2318 review): a single Normal component or nothing — a
    // drive-letter-prefixed id ("C:x") is refused instead of replacing
    // the root on join.
    let mut components = Path::new(id).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(root.join(id)),
        _ => Err(format!("extension id {id:?} is not a single path segment")),
    }
}

/// The `main` entry point lives INSIDE the extension: no absolute path,
/// no `..` component (#2318 review) — the chmod provably hits a file in
/// the staging directory.
fn validate_main(main: &str) -> Result<(), String> {
    let path = Path::new(main);
    // has_root, not is_absolute: windows root-relative ("/etc/passwd")
    // is not absolute but still replaces the root on join — same refusal.
    if path.has_root() {
        return Err(format!("main {main:?} is absolute"));
    }
    if path.components().any(|c| {
        matches!(
            c,
            Component::ParentDir | Component::CurDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return Err(format!("main {main:?} carries a . or .. component"));
    }
    Ok(())
}

fn id_hash(id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(id.as_bytes());
    // #2687: 16 bytes, not 4 — a 4-byte hash collides at a few thousand
    // ids and a collision clobbered another extension's .installing dir.
    hex(&hasher.finalize()[..16])
}

fn rename(from: &Path, to: &Path) -> Result<(), String> {
    fs::rename(from, to).map_err(|e| format!("rename {} → {}: {e}", from.display(), to.display()))
}

fn remove_dir_all_recursive(dir: &Path) -> Result<(), String> {
    fs::remove_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))
}

fn report(on_progress: Option<ProgressCb<'_>>, phase: &str, percent: f64) {
    if let Some(cb) = on_progress {
        cb(phase, percent);
    }
}

/// Remove one installed extension (the uninstall command): the directory
/// and its manifest go together; a missing directory is not an error.
pub fn uninstall(root: &Path, id: &str) -> Result<(), String> {
    let dir = install_dir_for(root, id)?;
    if !dir.exists() {
        return Ok(());
    }
    remove_dir_all_recursive(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::FileOptions;
    use zip::ZipWriter;

    fn zip_with(root: &Path, files: &[(&str, &[u8])]) -> PathBuf {
        fs::create_dir_all(root).expect("fixture dir");
        let path = root.join("fixture.zip");
        let file = fs::File::create(&path).expect("create");
        let mut writer = ZipWriter::new(file);
        for (name, bytes) in files {
            writer
                .start_file(*name, FileOptions::<()>::default())
                .expect("start");
            writer.write_all(bytes).expect("write");
        }
        writer.finish().expect("finish");
        path
    }

    fn manifest_json(id: &str, main: &str) -> Vec<u8> {
        format!(
            r#"{{"manifestVersion":1,"id":"{id}","name":"T","version":"1.0.0","main":"{main}"}}"#
        )
        .into_bytes()
    }

    #[test]
    fn a_good_archive_installs_and_shadows_nothing() {
        let root = std::env::temp_dir().join(format!("querya-install-{}", std::process::id()));
        let archive = zip_with(
            &root,
            &[
                (
                    "manifest.json",
                    &manifest_json("querya.sample", "querya-ext-sample")[..],
                ),
                ("querya-ext-sample", b"#!/bin/sh\n"),
            ],
        );
        let installed = install_archive(&archive, None, &root.join("extensions"), "0.1.0", None)
            .expect("install");
        assert_eq!(installed.id, "querya.sample");
        assert_eq!(installed.source, Source::Install);
        assert!(installed.executable.is_file());
        // The executable runs (unix mode parity).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&installed.executable)
                .expect("stat")
                .permissions()
                .mode();
            assert_ne!(mode & 0o111, 0, "the entry point is executable");
        }
        remove_dir_all_recursive(&root).ok();
    }

    #[test]
    fn a_sha_mismatch_is_fail_closed() {
        let root = std::env::temp_dir().join(format!("querya-install-sha-{}", std::process::id()));
        let archive = zip_with(
            &root,
            &[
                ("manifest.json", &manifest_json("querya.sample", "bin")[..]),
                ("bin", b"x"),
            ],
        );
        let err = install_archive(&archive, Some("deadbeef"), &root, "0.1.0", None)
            .expect_err("mismatch");
        assert!(err.contains("SHA256 checksum mismatch"), "{err}");
        // Nothing landed: the install directory holds no staging residue.
        assert!(!root.join("querya.sample").exists());
        remove_dir_all_recursive(&root).ok();
    }

    /// #2376: the sandbox policy gates the install — a database_driver
    /// without a sandbox block, or with one the policy rejects, is a
    /// Preview listing: recognized, reported, not installed.
    #[test]
    fn a_driver_without_a_passing_sandbox_block_is_refused() {
        let dir =
            std::env::temp_dir().join(format!("querya-installer-gate-{}", std::process::id()));
        let no_block = zip_with(
            &dir,
            &[
                (
                    "manifest.json",
                    br#"{"manifestVersion":1,"id":"querya.nd-driver","name":"ND","version":"1.0.0","type":"database_driver","main":"querya-ext-nd","contributions":{"drivers":[{"driverId":"nd"}]}}"# as &[u8],
                ),
                ("querya-ext-nd", b"x"),
            ],
        );
        let err = install_archive(&no_block, None, &dir.join("root"), "0.4.0", None)
            .expect_err("no sandbox block");
        assert!(err.contains("sandbox policy"), "{err}");
        assert!(err.contains("sandbox block"), "{err}");

        let rejected = zip_with(
            &dir,
            &[
                (
                    "manifest.json",
                    br#"{"manifestVersion":1,"id":"querya.bad-driver","name":"B","version":"1.0.0","type":"database_driver","main":"querya-ext-bad","contributions":{"drivers":[{"driverId":"bad"}]},"sandbox":{"engine":"wasm"}}"# as &[u8],
                ),
                ("querya-ext-bad", b"x"),
            ],
        );
        let err = install_archive(&rejected, None, &dir.join("root"), "0.4.0", None)
            .expect_err("rejected block");
        assert!(err.contains("engine"), "{err}");

        // #2376 review: install success implies catalog visibility — a
        // driverless database_driver refuses with the scan's own reason.
        let driverless = zip_with(
            &dir,
            &[
                (
                    "manifest.json",
                    br#"{"manifestVersion":1,"id":"querya.empty-driver","name":"E","version":"1.0.0","type":"database_driver","main":"querya-ext-e","sandbox":{"engine":"process"}}"# as &[u8],
                ),
                ("querya-ext-e", b"x"),
            ],
        );
        let err = install_archive(&driverless, None, &dir.join("root"), "0.4.0", None)
            .expect_err("driverless");
        assert!(err.contains("names no driver"), "{err}");

        // A script extension is not gated by the driver policy.
        let script = zip_with(
            &dir,
            &[
                (
                    "manifest.json",
                    br#"{"manifestVersion":1,"id":"querya.plain-script","name":"S","version":"1.0.0","type":"script","main":"querya-ext-s"}"# as &[u8],
                ),
                ("querya-ext-s", b"x"),
            ],
        );
        install_archive(&script, None, &dir.join("root"), "0.4.0", None)
            .expect("the script installs ungated");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #2376 review: the marketplace path installs a theme exactly like
    /// the registry scan — no main check, the root as the placeholder,
    /// `spawns: false`.
    #[test]
    fn a_theme_installs_from_an_archive_without_a_main() {
        let dir =
            std::env::temp_dir().join(format!("querya-installer-theme-{}", std::process::id()));
        let theme = zip_with(
            &dir,
            &[
                (
                    "manifest.json",
                    br#"{"manifestVersion":1,"id":"querya.dark-theme","name":"Dark","version":"1.0.0","type":"theme"}"# as &[u8],
                ),
            ],
        );
        let installed =
            install_archive(&theme, None, &dir.join("root"), "0.4.0", None).expect("theme");
        assert!(!installed.spawns);
        assert_eq!(
            installed.executable,
            dir.join("root").join("querya.dark-theme")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_zip_slip_entry_is_refused() {
        let root = std::env::temp_dir().join(format!("querya-install-slip-{}", std::process::id()));
        let archive = zip_with(
            &root,
            &[
                ("manifest.json", &manifest_json("querya.sample", "bin")[..]),
                ("bin", b"x"),
                ("../escaped.txt", b"evil"),
            ],
        );
        let err = install_archive(&archive, None, &root, "0.1.0", None).expect_err("slip");
        assert!(err.contains("unsafe path"), "{err}");
        remove_dir_all_recursive(&root).ok();
    }

    #[test]
    fn the_common_prefix_is_stripped() {
        // Marketplaces ship `<id>-<version>/…` — the manifest and files
        // land at the archive root after the strip.
        let root =
            std::env::temp_dir().join(format!("querya-install-prefix-{}", std::process::id()));
        let archive = zip_with(
            &root,
            &[
                (
                    "sample-1.0.0/manifest.json",
                    &manifest_json("querya.sample", "bin")[..],
                ),
                ("sample-1.0.0/bin", b"x"),
            ],
        );
        let installed = install_archive(&archive, None, &root, "0.1.0", None).expect("install");
        assert!(installed.executable.is_file());
        remove_dir_all_recursive(&root).ok();
    }

    #[test]
    fn a_missing_entry_point_fails_before_the_swap() {
        let root = std::env::temp_dir().join(format!("querya-install-main-{}", std::process::id()));
        let archive = zip_with(
            &root,
            &[("manifest.json", &manifest_json("querya.sample", "gone")[..])],
        );
        let err = install_archive(&archive, None, &root, "0.1.0", None).expect_err("missing main");
        assert!(err.contains("entry point not found"), "{err}");
        // No staging residue.
        assert!(
            fs::read_dir(&root).expect("dir").count() <= 1,
            "the fixture zip is the only file"
        );
        remove_dir_all_recursive(&root).ok();
    }

    #[test]
    fn a_traversal_id_is_refused() {
        // The id becomes a path once — `../escape` must not leave the root.
        let root = std::env::temp_dir().join(format!("querya-install-trav-{}", std::process::id()));
        fs::create_dir_all(&root).expect("dir");
        let archive = zip_with(
            &root,
            &[
                ("manifest.json", &manifest_json("../escape", "bin")[..]),
                ("bin", b"x"),
            ],
        );
        let err = install_archive(&archive, None, &root, "0.1.0", None).expect_err("traversal");
        assert!(err.contains("single path segment"), "{err}");
        // An absolute main is refused the same way.
        let archive = zip_with(
            &root.join("sub"),
            &[(
                "manifest.json",
                &manifest_json("querya.abs", "/etc/passwd")[..],
            )],
        );
        let err = install_archive(&archive, None, &root, "0.1.0", None).expect_err("absolute main");
        assert!(err.contains("absolute"), "{err}");
        remove_dir_all_recursive(&root).ok();
    }

    #[test]
    fn uninstall_removes_the_directory() {
        let root =
            std::env::temp_dir().join(format!("querya-install-uninstall-{}", std::process::id()));
        let archive = zip_with(
            &root,
            &[
                ("manifest.json", &manifest_json("querya.sample", "bin")[..]),
                ("bin", b"x"),
            ],
        );
        let installed = install_archive(&archive, None, &root, "0.1.0", None).expect("install");
        assert!(installed.path.is_dir());
        uninstall(&root, "querya.sample").expect("uninstall");
        assert!(!installed.path.exists());
        // A missing directory is not an error.
        uninstall(&root, "querya.sample").expect("idempotent");
        remove_dir_all_recursive(&root).ok();
    }
}
