//! The extension manifest (`manifest.json`) — parsed and validated in Rust
//! (#2300; parity with Flutter's `ExtensionManifest`).
//!
//! The host looks for a manifest next to the extension executable; a found
//! manifest supplies the plugin id (sandbox env + handshake fallback) and
//! its `engines.querya_desktop` range is checked against the app version.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// The manifest format this build reads (Flutter:
/// `ExtensionManifest.currentManifestVersion`).
pub const CURRENT_MANIFEST_VERSION: i64 = 1;

fn default_manifest_version() -> i64 {
    CURRENT_MANIFEST_VERSION
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionManifest {
    /// Format of the file itself — validated against CURRENT_MANIFEST_VERSION.
    /// A manifest WITHOUT `manifestVersion` is format 1 — the documented
    /// flutter rule (`ExtensionManifest`), and the clickhouse driver ships
    /// that shape (#2375).
    #[serde(default = "default_manifest_version")]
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
    /// Capability flags (#2304): the known set mirrors the Flutter model
    /// (`ExtensionCapabilities`) — unknown booleans round-trip untouched.
    #[serde(default)]
    pub capabilities: Option<ManifestCapabilities>,
    /// Contributions block (#2304): the palette commands, validated
    /// against the `ext.` prefix rule.
    #[serde(default)]
    pub contributions: Option<ManifestContributions>,
    /// The extension's kind — the wire text (`database_driver`, `script`,
    /// `theme`, …). #2375: the driver session routes on it; the vocabulary
    /// stays open (an unknown kind is a value, not a parse error) because
    /// the Flutter side already publishes more kinds than this build
    /// consumes (#2376 owns the rest of the consumption).
    #[serde(rename = "type", default)]
    pub ext_type: Option<String>,
}

/// The recognized capability flags — the documented vocabulary (#2304,
/// parity with `ExtensionCapabilities` in the Flutter model).
pub const KNOWN_CAPABILITIES: &[&str] = &["databaseDriver", "sduiForms", "sduiPanels"];

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestCapabilities {
    #[serde(default)]
    pub database_driver: bool,
    /// Declarative today — recognized, not yet consumed (docs parity).
    #[serde(default)]
    pub sdui_forms: bool,
    /// Marks an extension that mounts SDUI panels (the hello-panel
    /// sample's contract).
    #[serde(default)]
    pub sdui_panels: bool,
    /// Unknown flags, preserved for round-trip (Flutter parity: only
    /// booleans ride along; a non-boolean value fails the parse — the
    /// Rust side is the stricter host, deliberately).
    #[serde(default, flatten)]
    pub extra: HashMap<String, bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestContributions {
    #[serde(default)]
    pub commands: Vec<ManifestCommand>,
    /// Drivers the extension contributes (#2375; the Flutter
    /// `DriverContribution` parity) — a `database_driver` extension names
    /// the driver ids its binary serves; New Connection resolves a saved
    /// connection's driver through this list.
    #[serde(default)]
    pub drivers: Vec<ManifestDriverContribution>,
}

/// One contributed database driver — the manifest half of an extension
/// driver choice (parity: `DriverContribution` in the Flutter model).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDriverContribution {
    pub driver_id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub default_port: Option<i64>,
    /// Relative path to the SDUI connection-form JSON — recognized and
    /// carried; the form renderer itself is a filed follow-up (#2375).
    #[serde(default)]
    pub connection_form_schema: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestCommand {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    /// Palette aliases — the Flutter `CommandContribution.aliases`
    /// fan-out parity (#2304 review).
    #[serde(default)]
    pub aliases: Vec<String>,
}

/// Whether an extension may publish a command id into the PALETTE —
/// contributions carry the `ext.` prefix so they cannot clobber the
/// built-ins (Flutter `isAllowedExtensionCommandId`, #2304).
///
/// The gate lives at the palette-sync layer, NOT the parse: flutter's
/// `ExtensionManifest.fromJson` keeps every command and
/// `extension_command_sync` filters. The clickhouse driver's shipped
/// commands (`clickhouse.optimizeFinal`) prove a real manifest may carry
/// non-prefixed ids — parse accepts, sync filters (#2375).
pub fn allowed_extension_command_id(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty() && !trimmed.starts_with("querya.") && trimmed.starts_with("ext.")
}

impl ExtensionManifest {
    /// Parse + validate a manifest document.
    pub fn parse(json: &str) -> Result<Self, String> {
        let mut manifest: Self =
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
        // #2304: a contribution command that would be FILTERED at palette
        // sync (no `ext.` prefix) is a manifest defect — fail closed.
        if let Some(contributions) = &mut manifest.contributions {
            // Normalize (Flutter's fromJson trims): the parsed form and
            // the STORED form are identical. The `ext.`-prefix rule is NOT
            // a parse error — the palette sync filters (flutter parity,
            // `extension_command_sync`); the clickhouse driver's shipped
            // manifest carries non-prefixed ids (#2375).
            for command in &mut contributions.commands {
                command.id = command.id.trim().to_owned();
                if let Some(title) = &mut command.title {
                    *title = title.trim().to_owned();
                }
                command.aliases = command
                    .aliases
                    .iter()
                    .map(|alias| alias.trim().to_owned())
                    .filter(|alias| !alias.is_empty())
                    .collect();
            }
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
        // The cargo range grammar separates comparators with commas AND
        // spaces; the semver crate takes commas only. The clickhouse driver
        // ships the space form (">=0.4.0 <3.0.0", #2375) — split on BOTH
        // separators and rejoin on commas.
        let range: String = range
            .split(',')
            .flat_map(|part| part.split_whitespace())
            .collect::<Vec<_>>()
            .join(",");
        let req = semver::VersionReq::parse(&range)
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
    pub fn find_near(executable: &Path) -> Result<Option<(ExtensionManifest, PathBuf)>, String> {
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
                    first_error.get_or_insert(format!("{}: {e}", candidate.display()));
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
    use std::sync::LazyLock;

    /// The CI schema gate (#2304 done-when) lives in the test build.
    static SAMPLE_MANIFEST_PATH: LazyLock<PathBuf> = LazyLock::new(|| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../extensions/hello-panel/manifest.json")
    });

    fn manifest_json(version: i64, id: &str, engines: Option<&str>) -> String {
        let engines = match engines {
            Some(range) => format!(r#","engines": {{"querya_desktop": "{range}"}}"#),
            None => String::new(),
        };
        format!(r#"{{"manifestVersion": {version}, "id": "{id}", "name": "T"{engines}}}"#)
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
        let err =
            ExtensionManifest::parse(&manifest_json(2, "x", None)).expect_err("format 2 is newer");
        assert!(err.contains("format 2"), "{err}");
    }

    #[test]
    fn an_empty_id_fails() {
        assert!(ExtensionManifest::parse(&manifest_json(1, "  ", None)).is_err());
    }

    #[test]
    fn engines_range_validates_the_app_version() {
        let ok = ExtensionManifest::parse(&manifest_json(1, "x", Some(">=0.1.0, <0.5.0"))).unwrap();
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
    fn capabilities_recognize_the_known_set() {
        let m = ExtensionManifest::parse(
            r#"{"manifestVersion":1,"id":"x","capabilities":{"sduiPanels":true,"futureFlag":true}}"#,
        )
        .expect("valid");
        let caps = m.capabilities.expect("capabilities");
        assert!(caps.sdui_panels, "sduiPanels is a KNOWN flag (#2304)");
        assert!(!caps.sdui_forms && !caps.database_driver);
        // Unknown flags ride along untouched (Flutter parity).
        assert_eq!(caps.extra.get("futureFlag"), Some(&true));
    }

    #[test]
    fn command_ids_are_trimmed_before_validation() {
        // A padded id must not slip the ext.-prefix rule by whitespace.
        let m = ExtensionManifest::parse(
            r#"{"manifestVersion":1,"id":"x","contributions":{"commands":[{"id":"  ext.padded  ","title":" T "}]}}"#,
        )
        .expect("padded id normalizes");
        let command = &m.contributions.as_ref().unwrap().commands[0];
        assert_eq!(command.id, "ext.padded");
        assert_eq!(command.title.as_deref(), Some("T"));
        // An empty-after-trim id is KEPT by the parse — the sync's prefix
        // gate drops it (`allowed_extension_command_id("")` is false).
        let blank = ExtensionManifest::parse(
            r#"{"manifestVersion":1,"id":"x","contributions":{"commands":[{"id":"   "}]}}"#,
        )
        .expect("the parse keeps the trimmed-empty id");
        assert_eq!(blank.contributions.as_ref().unwrap().commands[0].id, "");
        assert!(!allowed_extension_command_id(""));
    }

    /// The prefix rule gates the PALETTE, not the parse (#2375): flutter's
    /// fromJson keeps every command and the sync filters — the clickhouse
    /// driver ships non-prefixed ids the parse must accept.
    #[test]
    fn the_prefix_rule_gates_the_palette_not_the_parse() {
        let m = ExtensionManifest::parse(
            r#"{"manifestVersion":1,"id":"x","contributions":{"commands":[{"id":"helloPanel.open","title":"Open"}]}}"#,
        )
        .expect("the parse keeps non-prefixed ids");
        let commands = &m.contributions.as_ref().unwrap().commands;
        assert_eq!(commands.len(), 1);
        assert!(!allowed_extension_command_id(&commands[0].id));
        assert!(allowed_extension_command_id("ext.helloPanel.open"));
        assert!(!allowed_extension_command_id("querya.prefs"));
        // And a manifest without manifestVersion is format 1 — the
        // clickhouse driver ships that exact shape (#2375).
        let legacy = ExtensionManifest::parse(r#"{"id":"legacy","name":"L","main":"bin/x"}"#)
            .expect("manifestVersion defaults to 1");
        assert_eq!(legacy.manifest_version, CURRENT_MANIFEST_VERSION);
    }

    /// The CI schema gate (#2304 done-when): the sample manifest that
    /// authors copy is validated against the real rules — format, engines
    /// against THIS build, the capability vocabulary, and the command-id
    /// prefix rule.
    #[test]
    fn the_sample_manifest_passes_the_schema_gate() {
        let path = SAMPLE_MANIFEST_PATH.as_path();
        assert!(
            path.is_file(),
            "sample manifest missing: {}",
            path.display()
        );
        let raw = std::fs::read_to_string(path).expect("read");
        let m = ExtensionManifest::parse(&raw).expect("sample parses");
        m.validate_engines(env!("CARGO_PKG_VERSION"))
            .expect("engines match this build");
        let caps = m.capabilities.as_ref().expect("capabilities");
        assert!(caps.sdui_panels, "the sample declares sduiPanels");
        let commands = &m.contributions.as_ref().expect("commands").commands;
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].id, "ext.helloPanel.open");
        // The aliases fan-out survives the gate (#2304 review).
        assert_eq!(commands[0].aliases, ["sdui", "hello"]);
    }

    /// The Rust known-set mirrors the Flutter `ExtensionCapabilities`
    /// known set exactly (#2304 parity — a flag the other host does not
    /// know would silently land in ITS `extra`).
    #[test]
    fn the_known_capability_set_matches_flutter() {
        assert_eq!(
            KNOWN_CAPABILITIES,
            ["databaseDriver", "sduiForms", "sduiPanels"]
        );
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
