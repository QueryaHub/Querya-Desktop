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

/// Checks the channel's update manifest.
///
/// `Ok(None)` means the manifest announced no newer version; a failing
/// endpoint (the stub 404s until the first Tauri release) is an `Err`.
#[tauri::command]
pub async fn update_check(
    app: tauri::AppHandle,
    channel: String,
) -> Result<Option<UpdateInfo>, UpdateError> {
    let manifest = if channel == "dev" {
        DEV_MANIFEST
    } else {
        STABLE_MANIFEST
    };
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
