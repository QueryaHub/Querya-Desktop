//! Channel-aware update check on top of the updater plugin's machinery.
//!
//! The plugin's JS `check()` always queries the static endpoints from
//! `tauri.conf.json`; the Preferences *update channel* selects the manifest
//! here instead, so a dev-channel user sees the dev feed. Download and install
//! land with the real update feed (#1910 dual-ship).

use serde::Serialize;
use tauri_plugin_updater::UpdaterExt;
use time::format_description::well_known::Rfc3339;
use url::Url;

// Single source for the update endpoint (#2057): the plugin's JS `check()`
// is never called — `update_check` builds its own updater with these
// per-channel endpoints. `tauri.conf.json` keeps only the pubkey.
const RELEASES_BASE: &str = "https://github.com/QueryaHub/Querya-Desktop/releases/latest/download";
const STABLE_MANIFEST: &str = "querya-tauri-latest.json";
const DEV_MANIFEST: &str = "querya-tauri-latest-dev.json";

/// Update metadata sent to the frontend (fields are camelCase via serde).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// Version announced by the update server.
    pub version: String,
    /// Version of the running application.
    pub current_version: String,
    /// Release notes, when the server provides them.
    pub body: Option<String>,
    /// Publish date as RFC 3339, when the server provides one.
    pub date: Option<String>,
}

/// Typed update-check failure — the UI can branch on `kind` (#2126).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UpdateError {
    /// The manifest endpoint URL / updater builder rejected the setup.
    Manifest { message: String },
    /// The manifest fetch or parse failed.
    Check { message: String },
}

impl std::fmt::Display for UpdateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Manifest { message } | Self::Check { message } => f.write_str(message),
        }
    }
}

impl std::error::Error for UpdateError {}

/// #2753 test seam — the channel→manifest selection, extracted from
/// `update_check` so its logic is testable without a `tauri::AppHandle`.
fn manifest_for(channel: &str) -> &'static str {
    if channel == "dev" {
        DEV_MANIFEST
    } else {
        STABLE_MANIFEST
    }
}

/// Checks the channel's update manifest.
///
/// `Ok(None)` means the manifest announced no newer version; a failing
/// endpoint (the stub 404s until the first Tauri release) is an `Err`.
#[tauri::command]
pub async fn update_check(
    app: tauri::AppHandle,
    channel: String,
) -> Result<Option<UpdateInfo>, UpdateError> {
    let manifest = manifest_for(&channel);
    let endpoint = format!("{RELEASES_BASE}/{manifest}");
    let updater = app
        .updater_builder()
        .endpoints(vec![Url::parse(&endpoint).map_err(|e| {
            UpdateError::Manifest {
                message: e.to_string(),
            }
        })?])
        .map_err(|e| UpdateError::Manifest {
            message: e.to_string(),
        })?
        .build()
        .map_err(|e| UpdateError::Manifest {
            message: e.to_string(),
        })?;

    match updater.check().await.map_err(|e| UpdateError::Check {
        message: e.to_string(),
    })? {
        Some(update) => Ok(Some(UpdateInfo {
            version: update.version,
            current_version: update.current_version,
            body: update.body,
            // A date the formatter rejects is filtered out, not coerced to
            // `Some("")` — the UI renders `date ?? ""`-style fallbacks.
            date: update.date.and_then(|date| {
                date.format(&Rfc3339)
                    .ok()
                    .map(|formatted| formatted.to_string())
            }),
        })),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #2753: the only hot module without a test block — the channel
    /// selection rides the PRODUCTION function, and the wire shapes the
    /// UI branches on (camelCase info, tagged error) are pinned here.
    #[test]
    fn dev_channel_selects_the_dev_manifest() {
        assert_eq!(manifest_for("dev"), "querya-tauri-latest-dev.json");
    }

    #[test]
    fn any_other_channel_selects_the_stable_manifest() {
        assert_eq!(manifest_for("stable"), "querya-tauri-latest.json");
        assert_eq!(manifest_for(""), "querya-tauri-latest.json");
        assert_eq!(manifest_for("Dev"), "querya-tauri-latest.json");
    }

    #[test]
    fn update_error_serializes_with_a_kind_tag() {
        let json = serde_json::to_string(&UpdateError::Check {
            message: "404".into(),
        })
        .unwrap();
        assert_eq!(json, r#"{"kind":"check","message":"404"}"#);
        let m = UpdateError::Manifest {
            message: "bad url".into(),
        };
        assert_eq!(m.to_string(), "bad url");
    }

    #[test]
    fn update_info_is_camel_case_on_the_wire() {
        let info = UpdateInfo {
            version: "1.2.3".into(),
            current_version: "1.2.2".into(),
            body: None,
            date: None,
        };
        let json = serde_json::to_string(&info).unwrap();
        assert!(json.contains("\"currentVersion\""), "{json}");
        assert!(json.contains("\"version\":\"1.2.3\""), "{json}");
    }
}
