//! Resolve sample / packaged extension executables.

use std::env;
use std::path::PathBuf;

pub const HELLO_ENV: &str = "QUERYA_HELLO_PANEL_BIN";
const HELLO_NAME: &str = if cfg!(windows) {
    "querya-ext-hello-panel.exe"
} else {
    "querya-ext-hello-panel"
};

/// Platform suffix for a sidecar binary name.
fn sidecar_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

/// The id → sidecar binary-name conventions, tried in order (#2374): the
/// id verbatim, then the sample's `querya-ext-<suffix>` convention
/// (`querya.hello-panel` → `querya-ext-hello-panel`).
fn sidecar_candidates(id: &str) -> Vec<String> {
    let mut names = vec![sidecar_name(id)];
    if let Some(suffix) = id.strip_prefix("querya.") {
        names.push(sidecar_name(&format!(
            "querya-ext-{}",
            suffix.replace('.', "-")
        )));
    }
    names
}

/// Absolute path of a sidecar binary by name, resolved by walking the
/// current exe's ANCESTORS (#2374 CI round 2): cargo places the lib test
/// harness under `target/debug/deps/` locally but under a build-script
/// OUT_DIR on some layouts, and both sit below the profile directory where
/// `cargo build --bins` drops the plain-named sidecars. The ancestor walk
/// is the same trick `registry::catalog_directory` uses.
pub fn sidecar_executable(name: &str) -> Result<PathBuf, String> {
    if let Ok(exe) = env::current_exe() {
        for dir in exe.ancestors() {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(format!("sidecar binary not found: {name}"))
}

/// Resolve one extension's packaged sidecar by manifest id (#2374): the
/// id's own binary name first, then the `querya-ext-<suffix>` convention.
/// The registry scan is the primary source — this is the fallback for the
/// packaged shape, where the dev catalog (`apps/tauri/extensions`) does not
/// exist and the sample binary rides beside the app.
pub fn sidecar_for_extension(id: &str) -> Result<PathBuf, String> {
    let mut found = None;
    for name in sidecar_candidates(id) {
        if let Ok(path) = sidecar_executable(&name) {
            found = Some(path);
            break;
        }
    }
    found.ok_or_else(|| {
        format!(
            "no sidecar binary for extension {id} (tried {}, then the \
             querya-ext-<suffix> convention)",
            sidecar_name(id)
        )
    })
}

/// Absolute path to the hello-panel sample binary.
///
/// Order: `QUERYA_HELLO_PANEL_BIN` → sibling of current exe → Cargo target dir.
pub fn hello_panel_executable() -> Result<PathBuf, String> {
    if let Ok(raw) = env::var(HELLO_ENV) {
        let path = PathBuf::from(raw.trim());
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "{HELLO_ENV} is set but not a file: {}",
            path.display()
        ));
    }

    sidecar_executable(HELLO_NAME).map_err(|_| {
        format!(
            "hello-panel binary not found (set {HELLO_ENV} or build --bin querya-ext-hello-panel)"
        )
    })
}

#[cfg(test)]
mod tests {
    use super::{sidecar_candidates, sidecar_name, HELLO_NAME};

    #[test]
    fn sidecar_is_a_declared_bin() {
        let manifest = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"),
        )
        .expect("read Cargo.toml");
        let stem = HELLO_NAME.strip_suffix(".exe").unwrap_or(HELLO_NAME);
        assert!(
            manifest.contains(&format!("name = \"{stem}\"")),
            "{HELLO_NAME} is not a declared [[bin]] — the package jobs assert it \
             sits beside the app binary"
        );
    }

    #[test]
    fn id_conventions_cover_the_sample_and_the_id_verbatim() {
        // The sample's manifest id resolves through the querya-ext- convention.
        let candidates = sidecar_candidates("querya.hello-panel");
        assert!(candidates
            .iter()
            .any(|c| c.starts_with("querya-ext-hello-panel")));
        // …and an id that IS a binary name resolves verbatim (echo's shape).
        let echo = sidecar_candidates("querya-ext-echo");
        assert_eq!(
            echo.first().map(String::as_str),
            Some(sidecar_name("querya-ext-echo").as_str())
        );
    }
}
