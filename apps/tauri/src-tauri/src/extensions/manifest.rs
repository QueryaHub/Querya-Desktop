//! The extension manifest (`manifest.json`) — parsed and validated in Rust
//! (#2300; parity with Flutter's `ExtensionManifest`).
//!
//! The host looks for a manifest next to the extension executable; a found
//! manifest supplies the plugin id (sandbox env + handshake fallback) and
//! its `engines.querya_desktop` range is checked against the app version.

use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// The manifest format this build reads (Flutter:
/// `ExtensionManifest.currentManifestVersion`).
pub const CURRENT_MANIFEST_VERSION: i64 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionManifest {
    /// Format of the file itself — validated against CURRENT_MANIFEST_VERSION.
    pub manifest_version: i64,
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    /// The extension's own version — distinct from the manifest format.
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub publisher: Option<String>,
    #[serde(default)]
    pub main: Option<String>,
    /// `engines` — the host range lives under `querya_desktop`.
    #[serde(default)]
    pub engines: HashMap<String, String>,
}

impl ExtensionManifest {
    /// Parse + validate a manifest document.
    pub fn parse(json: &str) -> Result<Self, String> {
        let manifest: Self =
            serde_json::from_str(json).map_err(|e| format!("manifest.json: {e}"))?;
        if manifest.manifest_version > CURRENT_MANIFEST_VERSION {
            return Err(format!(
                "manifest format {}; this Querya Desktop reads format {} and older",
                manifest.manifest_version, CURRENT_MANIFEST_VERSION
            ));
        }
        if manifest.id.trim().is_empty() {
            return Err("manifest.json: empty extension id".into());
        }
        Ok(manifest)
    }

    /// The declared host range (`engines.querya_desktop`), if present.
    pub fn querya_desktop_range(&self) -> Option<&str> {
        self.engines.get("querya_desktop").map(String::as_str)
    }

    /// Validate the declared range against the app version — a range this
    /// build does not satisfy is a startup error, not a runtime surprise.
    pub fn validate_engines(&self, app_version: &str) -> Result<(), String> {
        let Some(range) = self.querya_desktop_range() else {
            return Ok(());
        };
        let req = semver::VersionReq::parse(range)
            .map_err(|e| format!("engines.querya_desktop {range:?}: {e}"))?;
        let ver = semver::Version::parse(app_version)
            .map_err(|e| format!("app version {app_version:?}: {e}"))?;
        if req.matches(&ver) {
            Ok(())
        } else {
            Err(format!(
                "extension \"{id}\" needs Querya Desktop {range}, this build is {app_version}",
                id = self.id
            ))
        }
    }

    /// Find the manifest for `executable`: `manifest.json` next to it, or
    /// one directory up (a packaged layout often keeps the manifest beside
    /// the payload directory). Returns the manifest AND its root directory
    /// (the sandbox ro-binds it).
    ///
    /// Tri-state (#2300 review): `Ok(None)` = no manifest anywhere;
    /// `Err` = a manifest IS present but unreadable/unparseable — a broken
    /// manifest surfaces as `ExtHostError::Manifest` instead of silently
    /// degrading to the no-manifest path. One broken candidate does not
    /// hide the next.
    pub fn find_near(
        executable: &Path,
    ) -> Result<Option<(ExtensionManifest, PathBuf)>, String> {
        let dir = match executable.parent() {
            Some(dir) => dir,
            None => return Ok(None),
        };
        let grandparent = dir.parent();
        let candidates: [Option<std::path::PathBuf>; 2] = [
            Some(dir.join("manifest.json")),
            grandparent.map(|p| p.join("manifest.json")),
        ];
        let mut first_error: Option<String> = None;
        for candidate in candidates.into_iter().flatten() {
            if !candidate.is_file() {
                continue;
            }
            let raw = match std::fs::read_to_string(&candidate) {
                Ok(raw) => raw,
                Err(e) => {
                    // Unreadable: remember and try the next candidate.
                    first_error
                        .get_or_insert(format!("{}: {e}", candidate.display()));
                    continue;
                }
            };
            match Self::parse(&raw) {
                Ok(manifest) => {
                    let root = match candidate.parent() {
                        Some(parent) => parent.to_path_buf(),
                        None => continue,
                    };
                    return Ok(Some((manifest, root)));
                }
                Err(e) => {
                    first_error.get_or_insert(e);
                }
            }
        }
        match first_error {
            Some(message) => Err(message),
            None => Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest_json(version: i64, id: &str, engines: Option<&str>) -> String {
        let engines = match engines {
            Some(range) => format!(r#","engines": {{"querya_desktop": "{range}"}}"#),
            None => String::new(),
        };
        format!(
            r#"{{"manifestVersion": {version}, "id": "{id}", "name": "T"{engines}}}"#
        )
    }

    #[test]
    fn parses_the_sample_shape() {
        let m = ExtensionManifest::parse(&manifest_json(1, "querya.hello-panel", Some(">=0.1.0")))
            .expect("valid");
        assert_eq!(m.manifest_version, 1);
        assert_eq!(m.id, "querya.hello-panel");
        assert_eq!(m.querya_desktop_range(), Some(">=0.1.0"));
    }

    #[test]
    fn a_future_format_fails_closed() {
        let err = ExtensionManifest::parse(&manifest_json(2, "x", None))
            .expect_err("format 2 is newer");
        assert!(err.contains("format 2"), "{err}");
    }

    #[test]
    fn an_empty_id_fails() {
        assert!(ExtensionManifest::parse(&manifest_json(1, "  ", None)).is_err());
    }

    #[test]
    fn engines_range_validates_the_app_version() {
        let ok =
            ExtensionManifest::parse(&manifest_json(1, "x", Some(">=0.1.0, <0.5.0"))).unwrap();
        assert!(ok.validate_engines("0.4.7").is_ok());
        let bad = ok.validate_engines("0.5.0");
        assert!(bad.is_err() && bad.unwrap_err().contains("0.5.0"));
        // No declared range: every build passes.
        let loose = ExtensionManifest::parse(&manifest_json(1, "x", None)).unwrap();
        assert!(loose.validate_engines("9.9.9").is_ok());
    }

    #[test]
    fn a_broken_manifest_fails_closed() {
        let dir = std::env::temp_dir().join(format!("querya-broken-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        std::fs::write(dir.join("manifest.json"), "{not json").expect("write");
        let err = ExtensionManifest::find_near(&dir.join("querya-ext-x"))
            .expect_err("a present-but-broken manifest is an error");
        assert!(err.contains("manifest.json"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn find_near_reads_the_payload_directory() {
        let dir = std::env::temp_dir().join(format!("querya-manifest-{}", std::process::id()));
        let payload = dir.join("payload");
        std::fs::create_dir_all(&payload).expect("dirs");
        std::fs::write(
            dir.join("manifest.json"),
            manifest_json(1, "querya.located", Some(">=0.1.0")),
        )
        .expect("manifest");
        let exe = payload.join("querya-ext-located");
        let (manifest, root) = ExtensionManifest::find_near(&exe)
            .expect("the call itself succeeds")
            .expect("the manifest is found");
        assert_eq!(manifest.id, "querya.located");
        assert_eq!(root, dir);
        std::fs::remove_dir_all(&dir).ok();
    }
}
