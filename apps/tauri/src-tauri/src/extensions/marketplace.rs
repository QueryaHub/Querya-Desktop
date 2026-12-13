//! The marketplace side of the installer (#2318) — Flutter culture:
//! `StaticRegistryRepository.parseIndexDetailed` (index filters) +
//! `HttpMarketplaceRepository` (download retry, sha256 fail-closed).
//!
//! The index is the published `index.json`; an entry becomes an archive
//! URL + checksum once the platform build is resolved. The download
//! retries once on a network blip (M8) — a flaky link must not fail an
//! install that the cache would have served.

use std::path::Path;
use std::time::Duration;

use serde_json::Value;

use super::installer;
use super::registry::InstalledExtension;

/// The published registry index (Flutter parity:
/// StaticRegistryRepository.defaultIndexUrl).
pub const DEFAULT_INDEX_URL: &str = "https://queryahub.github.io/extensions/index.json";

/// The index format this build reads (Flutter `supportedSchema`).
pub const SUPPORTED_SCHEMA: i64 = 1;

/// How many times the download tries before failing (Flutter parity:
/// `_downloadAttempts = 2`, one second of backoff between).
const DOWNLOAD_ATTEMPTS: usize = 2;

/// One installable marketplace entry — the platform build resolved.
/// The card fields (#2319) ride along: the UI shows name/description/
/// publisher without a second round-trip.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceEntry {
    pub id: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub publisher: Option<String>,
    pub version: Option<String>,
    pub download_url: String,
    pub sha256: String,
}

/// This machine's key in the index's `platforms` map (the same vocabulary
/// the Flutter side uses: `<os>-<arch>` with darwin→macos and x64/arm64).
pub fn platform_key() -> &'static str {
    // std::env::consts already speaks the OS vocabulary; only the arch
    // needs mapping (x86_64→x64, aarch64→arm64).
    let os = std::env::consts::OS;
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    // The known set is closed; anything else leaks a documented fallback.
    match (os, arch) {
        ("linux", "x64") => "linux-x64",
        ("linux", "arm64") => "linux-arm64",
        ("macos", "arm64") => "macos-arm64",
        ("macos", "x64") => "macos-x64",
        ("windows", "x64") => "windows-x64",
        _ => Box::leak(format!("{os}-{arch}").into_boxed_str()),
    }
}

/// Parse the index document: schema check, then every entry that is not
/// yanked, has a platform build for THIS machine, and carries a release
/// URL + checksum. One malformed entry never hides the rest (Flutter
/// parity — the registry lists what it can).
pub fn parse_index(doc: &Value, platform: &str) -> Vec<MarketplaceEntry> {
    let Some(objects) = doc.get("extensions").and_then(Value::as_array) else {
        return Vec::new();
    };
    let schema = doc.get("schema").and_then(Value::as_i64);
    if schema != Some(SUPPORTED_SCHEMA) {
        // A foreign format is the caller's error — surfaced through the
        // empty list plus a diagnostic row upstream.
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry in objects {
        let Some(id) = entry.get("id").and_then(Value::as_str) else {
            continue;
        };
        if entry.get("yanked").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(build) = entry.get("platforms").and_then(|p| p.get(platform)) else {
            continue;
        };
        let Some(download_url) = build.get("downloadUrl").and_then(Value::as_str) else {
            continue;
        };
        let sha256 = match build.get("sha256").and_then(Value::as_str) {
            Some(sha) if !sha.trim().is_empty() => sha.trim().to_owned(),
            _ => continue,
        };
        out.push(MarketplaceEntry {
            id: id.to_owned(),
            name: entry.get("name").and_then(Value::as_str).map(str::to_owned),
            description: entry
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_owned),
            publisher: entry
                .get("publisher")
                .and_then(Value::as_str)
                .map(str::to_owned),
            version: entry
                .get("version")
                .and_then(Value::as_str)
                .map(str::to_owned),
            download_url: download_url.to_owned(),
            sha256,
        });
    }
    out
}

/// Download with one retry (M8): a blip fails the attempt, the backoff
/// waits, the second failure is the error.
pub async fn download(client: &reqwest::Client, url: &str, dest: &Path) -> Result<(), String> {
    let mut last = String::from("no attempt made");
    for attempt in 1..=DOWNLOAD_ATTEMPTS {
        match client.get(url).send().await {
            Ok(response) if response.status().is_success() => {
                let bytes = response
                    .bytes()
                    .await
                    .map_err(|e| format!("GET {url}: {e}"))?;
                std::fs::write(dest, &bytes).map_err(|e| format!("{}: {e}", dest.display()))?;
                return Ok(());
            }
            Ok(response) => {
                last = format!("GET {url}: HTTP {}", response.status());
            }
            Err(e) => {
                last = format!("GET {url}: {e}");
            }
        }
        if attempt < DOWNLOAD_ATTEMPTS {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    Err(format!("{last} (after {DOWNLOAD_ATTEMPTS} attempts)"))
}

/// The full marketplace install: fetch the index, find the entry,
/// download, verify, extract, register (via the install directory —
/// discovery #2317 picks it up). The archive is staged beside the
/// destination and removed afterwards, like Flutter's tempDownload.
pub async fn install_from_marketplace(
    client: &reqwest::Client,
    id: &str,
    index_url: &str,
    root: &Path,
    app_version: &str,
    on_progress: Option<super::installer::ProgressCb<'_>>,
) -> Result<InstalledExtension, String> {
    report(on_progress, "fetch", 0.05);
    let response = client
        .get(index_url)
        .send()
        .await
        .map_err(|e| format!("registry index: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("registry index: HTTP {}", response.status()));
    }
    let doc: Value = response
        .json()
        .await
        .map_err(|e| format!("registry index is not JSON: {e}"))?;
    let entries = parse_index(&doc, platform_key());
    if entries.is_empty() && doc.get("schema").and_then(Value::as_i64) != Some(SUPPORTED_SCHEMA) {
        return Err(format!(
            "the registry uses index format {:?}; this Querya reads format {SUPPORTED_SCHEMA}",
            doc.get("schema")
        ));
    }
    let entry = entries.iter().find(|e| e.id == id).ok_or_else(|| {
        format!(
            "\"{id}\" is not in the marketplace index for {}",
            platform_key()
        )
    })?;

    report(on_progress, "download", 0.1);
    let staging = root.join(format!(".marketplace-{id}.download"));
    std::fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;
    download(client, &entry.download_url, &staging).await?;

    // Fail closed on an index/manifest id mismatch: the session stop
    // above keyed the ENTRY id, and the install lands under the
    // MANIFEST id — a difference would leave the wrong session running
    // (#2318 review).
    let manifest = installer::peek_manifest(&staging)?;
    if manifest.id != entry.id {
        std::fs::remove_file(&staging).ok();
        return Err(format!(
            "index says '{}' but the archive's manifest is '{}'",
            id, manifest.id
        ));
    }

    let result = installer::install_archive(
        &staging,
        Some(&entry.sha256),
        root,
        app_version,
        on_progress,
    );
    std::fs::remove_file(&staging).ok();
    result
}

fn report(on_progress: Option<super::installer::ProgressCb<'_>>, phase: &str, percent: f64) {
    if let Some(cb) = on_progress {
        cb(phase, percent);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_index_resolves_the_platform_build() {
        let doc = json!({
            "schema": 1,
            "extensions": [
                {
                    "id": "querya.good",
                    "version": "1.0.0",
                    "platforms": {
                        "linux-x64": {
                            "downloadUrl": "https://example.com/good-1.0.0.zip",
                            "sha256": "abc123",
                            "main": "querya-ext-good"
                        }
                    }
                },
                {
                    "id": "querya.yanked",
                    "yanked": true,
                    "platforms": {
                        "linux-x64": {"downloadUrl": "https://example.com/y.zip", "sha256": "d"}
                    }
                },
                {
                    "id": "querya.other-platform",
                    "platforms": {
                        "windows-x64": {"downloadUrl": "https://example.com/o.zip", "sha256": "e"}
                    }
                },
                {
                    "id": "querya.no-sha",
                    "platforms": {
                        "linux-x64": {"downloadUrl": "https://example.com/n.zip", "sha256": "  "}
                    }
                },
                {"id": "querya.no-platforms"}
            ]
        });
        let entries = parse_index(&doc, "linux-x64");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, "querya.good");
        assert_eq!(entries[0].sha256, "abc123");
        assert_eq!(entries[0].version.as_deref(), Some("1.0.0"));
    }

    #[test]
    fn a_foreign_schema_lists_nothing() {
        let doc = json!({"schema": 2, "extensions": []});
        assert!(parse_index(&doc, "linux-x64").is_empty());
    }

    #[test]
    fn the_platform_key_is_the_index_vocabulary() {
        let key = platform_key();
        assert!(
            [
                "linux-x64",
                "linux-arm64",
                "macos-arm64",
                "macos-x64",
                "windows-x64"
            ]
            .contains(&key),
            "unexpected platform key {key}"
        );
    }
}
