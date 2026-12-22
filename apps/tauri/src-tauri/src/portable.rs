//! Portable data root — the Tauri parity of Flutter `AppDataRoot`
//! (`lib/core/storage/app_data_root.dart`, #2106): ONE place resolves where
//! local data lives, and every data path (profile DB, themes, extensions)
//! goes through [`data_directory`] / [`resolve_portable_root`] instead of
//! re-deriving it.
//!
//! Default: OS application-support (`dirs::data_dir`). Portable: when
//! `QUERYA_PORTABLE` is truthy (`1` / `true` / `yes` / `on`, trimmed,
//! case-insensitive) and/or a marker file (`.portable` / `portable.txt`)
//! sits next to the binary (on an AppImage, next to the `.AppImage` file),
//! data lives under a `QueryaData/` sidecar folder next to it — created on
//! demand. An existing `QueryaData/` folder alone also enables portable
//! (Flutter parity). Secrets stay in the OS keyring either way.

use std::path::{Path, PathBuf};

/// Env var that forces portable mode when truthy.
pub const ENV_PORTABLE: &str = "QUERYA_PORTABLE";
/// The portable sidecar folder name (next to the binary).
pub const SIDECAR_DIR_NAME: &str = "QueryaData";
/// Marker files: either one next to the binary turns portable on.
const MARKER_FILE: &str = ".portable";
const MARKER_ALT: &str = "portable.txt";

/// Test seam — Flutter `mockInstallDirectory` parity: when set, it replaces
/// the exe/AppImage-derived install dir. Tests only; `None` = derive.
#[cfg(test)]
static MOCK_INSTALL_DIR: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

/// Directory containing the running binary — or the AppImage file's parent.
/// `None` only when `current_exe` itself does not resolve. An `$APPIMAGE`
/// that is unset OR blank falls through to the exe (Flutter parity:
/// `AppDataRoot.installDirectoryPath`).
fn install_directory() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(dir) = MOCK_INSTALL_DIR.lock().unwrap().clone() {
        return Some(dir);
    }
    if let Ok(appimage) = std::env::var("APPIMAGE") {
        if !appimage.trim().is_empty() {
            return Path::new(appimage.trim()).parent().map(Path::to_path_buf);
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
}

/// True when the raw `QUERYA_PORTABLE` value is one of the Flutter truthy
/// words (`1` / `true` / `yes` / `on`) — trimmed, case-insensitive.
fn env_requests_portable(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

/// The portable decision for one install directory, with the raw env value
/// passed in — the pure core both [`resolve_portable_root`] and the tests
/// ride on. When forced or marked, the `QueryaData/` sidecar is created if
/// missing; an existing sidecar alone also resolves portable (Flutter
/// parity); anything else is `None` (OS app-support). A read-only install
/// dir cannot grow the sidecar — that is `None` too, never a path that
/// does not exist (#2731).
pub fn portable_root_for(install_dir: &Path, env_raw: Option<&str>) -> Option<PathBuf> {
    let sidecar = install_dir.join(SIDECAR_DIR_NAME);
    let marked = install_dir.join(MARKER_FILE).exists() || install_dir.join(MARKER_ALT).exists();
    if env_requests_portable(env_raw) || marked {
        // #2731: the swallowed Err used to hand back a nonexistent sidecar
        // (Windows Program Files) — the first write then failed far from
        // the cause. Err falls through to the `sidecar.exists()` line: a
        // read-only dir without a sidecar resolves to the OS data dir.
        if std::fs::create_dir_all(&sidecar).is_ok() {
            return Some(sidecar);
        }
    }
    sidecar.exists().then_some(sidecar)
}

/// The portable data root for THIS install, or `None` when the app runs
/// from OS app-support paths.
pub fn resolve_portable_root() -> Option<PathBuf> {
    let dir = install_directory()?;
    portable_root_for(&dir, std::env::var(ENV_PORTABLE).ok().as_deref())
}

/// The data directory every local path hangs off: the portable root, or
/// OS application-support (`dirs::data_dir`; the temp-dir fallback keeps
/// the pre-#2106 `ProfileStore::default_path` behaviour on a host with no
/// data dir).
pub fn data_directory() -> PathBuf {
    resolve_portable_root().unwrap_or_else(|| dirs::data_dir().unwrap_or_else(std::env::temp_dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "querya-portable-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create tmp dir");
        dir
    }

    #[test]
    fn env_truthy_values_match_flutter() {
        for raw in ["1", "true", "yes", "on", " TRUE ", "On"] {
            assert!(
                env_requests_portable(Some(raw)),
                "{raw:?} should force portable"
            );
        }
        for raw in [None, Some(""), Some("0"), Some("false"), Some("maybe")] {
            assert!(
                !env_requests_portable(raw),
                "{raw:?} should not force portable"
            );
        }
    }

    #[test]
    fn marker_or_env_creates_the_sidecar_next_to_the_binary() {
        let dir = tmp_dir("marker");
        std::fs::write(dir.join(".portable"), "").expect("write marker");
        let root = portable_root_for(&dir, None).expect("marker enables portable");
        assert_eq!(root, dir.join(SIDECAR_DIR_NAME));
        assert!(root.is_dir(), "the sidecar is created on demand");

        let dir = tmp_dir("marker-alt");
        std::fs::write(dir.join("portable.txt"), "").expect("write alt marker");
        assert_eq!(
            portable_root_for(&dir, None),
            Some(dir.join(SIDECAR_DIR_NAME))
        );

        let dir = tmp_dir("env");
        assert_eq!(
            portable_root_for(&dir, Some("true")),
            Some(dir.join(SIDECAR_DIR_NAME))
        );
        assert!(dir.join(SIDECAR_DIR_NAME).is_dir());
    }

    #[test]
    fn existing_sidecar_alone_enables_portable() {
        // Flutter parity (AppDataRoot.resolvePortableRoot): an existing
        // QueryaData folder resolves portable with no marker and no env.
        let dir = tmp_dir("sidecar");
        assert_eq!(portable_root_for(&dir, None), None);
        std::fs::create_dir(dir.join(SIDECAR_DIR_NAME)).expect("create sidecar");
        assert_eq!(
            portable_root_for(&dir, None),
            Some(dir.join(SIDECAR_DIR_NAME))
        );
    }

    /// #2731: a read-only install dir (Windows Program Files) cannot grow
    /// the sidecar — the decision falls through to `None` (the OS data
    /// dir) instead of handing back a path that does not exist, so the
    /// first write fails at the cause and not far from it.
    #[cfg(unix)]
    #[test]
    fn read_only_install_dir_falls_through_to_none() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmp_dir("readonly");
        std::fs::write(dir.join(".portable"), "").expect("write marker");
        let set_mode = |mode: u32| {
            let mut perms = std::fs::metadata(&dir).unwrap().permissions();
            perms.set_mode(mode);
            std::fs::set_permissions(&dir, perms).unwrap();
        };
        set_mode(0o555);
        // A root-ish environment ignores the mode — probe before asserting.
        if std::fs::create_dir_all(dir.join("probe")).is_ok() {
            std::fs::remove_dir_all(dir.join("probe")).ok();
            set_mode(0o755);
            eprintln!("skip read-only probe: the test user writes to a 0555 dir");
            return;
        }
        assert_eq!(portable_root_for(&dir, None), None);
        assert_eq!(portable_root_for(&dir, Some("true")), None);
        set_mode(0o755);
    }

    /// Drop-guard: clears the install-dir mock even on a panic, so a leaked
    /// mock can never flip a later test's install directory.
    struct MockInstallDirGuard;
    impl Drop for MockInstallDirGuard {
        fn drop(&mut self) {
            set_mock_install_dir(None);
        }
    }

    fn set_mock_install_dir(dir: Option<&Path>) {
        *MOCK_INSTALL_DIR.lock().unwrap() = dir.map(Path::to_path_buf);
    }

    #[test]
    fn install_directory_and_resolution_entry_points() {
        // ONE test owns BOTH process-global knobs — the APPIMAGE env and
        // the install-dir mock — because parallel tests would otherwise
        // flip each other's install directory mid-assert.
        let exe_dir = std::env::current_exe()
            .expect("current exe")
            .parent()
            .map(Path::to_path_buf);

        // The AppImage FILE's parent is the install dir (packaging.md —
        // Linux AppImage rule); unset OR blank falls through to the exe's
        // own directory (plain installs — Flutter installDirectoryPath).
        let dir = tmp_dir("appimage");
        let appimage = dir.join("Querya-0.4.0-x86_64.AppImage");
        std::fs::write(&appimage, "").expect("write appimage stub");
        std::env::set_var("APPIMAGE", &appimage);
        assert_eq!(install_directory(), Some(dir.clone()));
        std::env::remove_var("APPIMAGE");
        assert_eq!(install_directory(), exe_dir);
        std::env::set_var("APPIMAGE", "");
        assert_eq!(install_directory(), exe_dir);
        std::env::remove_var("APPIMAGE");

        // The REAL entry points over the mock seam: a marker beside the
        // binary flips resolution to the sidecar (created on demand), with
        // no marker the data dir is OS application-support.
        let _guard = MockInstallDirGuard;
        let entry_dir = tmp_dir("entry");
        set_mock_install_dir(Some(&entry_dir));
        assert_eq!(resolve_portable_root(), None);
        assert_eq!(
            data_directory(),
            dirs::data_dir().unwrap_or_else(std::env::temp_dir)
        );
        std::fs::write(entry_dir.join(MARKER_FILE), "").expect("write marker");
        assert_eq!(
            resolve_portable_root(),
            Some(entry_dir.join(SIDECAR_DIR_NAME))
        );
        assert!(entry_dir.join(SIDECAR_DIR_NAME).is_dir());
        assert_eq!(data_directory(), entry_dir.join(SIDECAR_DIR_NAME));
    }
}
