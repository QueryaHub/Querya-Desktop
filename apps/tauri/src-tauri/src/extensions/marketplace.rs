//! The marketplace side of the installer (#2318) — Flutter culture:
//! `StaticRegistryRepository.parseIndexDetailed` (index filters) +
//! `HttpMarketplaceRepository` (download retry, sha256 fail-closed).
//!
//! The index is the published `index.json`; an entry becomes an archive
//! URL + checksum once the platform build is resolved. The download
//! retries once on a network blip (M8) — a flaky link must not fail an
//! install that the cache would have served.

use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use url::Url;

use super::installer;
use super::registry::InstalledExtension;
use crate::themes::remote::policy_allows;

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

/// How the index document parsed (#2378): the tab distinguishes EMPTY
/// (a real schema, zero kept) from BROKEN (the document itself failed)
/// from INCOMPATIBLE (a foreign schema) — and the drop reasons stay
/// visible instead of collapsing into "empty".
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexParseStats {
    /// Entries the document carried.
    pub parsed: usize,
    /// Entries that survived the filter.
    pub kept: usize,
    /// One row per dropped entry — `{id or #index} — {reason}` (an
    /// entry without an id drops as `#<index> — no id`).
    pub dropped: Vec<String>,
    /// The document's schema value, when it carried one.
    pub schema: Option<i64>,
    /// True when the document itself failed to parse into entries — the
    /// index is BROKEN, not empty.
    pub broken: bool,
}

/// The marketplace list surface (#2378): entries + the parse stats + the
/// stale marker — a failed refresh keeps the LAST-GOOD index instead of
/// emptying the tab.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceIndexListing {
    pub entries: Vec<MarketplaceEntry>,
    pub stats: IndexParseStats,
    /// True when the fetch failed and the last-good index is shown.
    pub stale: bool,
}

/// The last-good index document (#2378) — a successful fetch REPLACES
/// it; a failed refresh falls back to it with the stale marker. The
/// process lifetime is enough: the tab's empty state is per-session, and
/// the cache exists to survive a single hiccup, not a restart.
static LAST_GOOD_INDEX: Mutex<Option<Value>> = Mutex::new(None);

/// The marketplace trust gate (#2730): the index and the archive URLs
/// ride the SAME HTTPS policy the theme path enforces (`policy_allows` —
/// public HTTPS only in release, the private/loopback relaxation in a
/// debug build). An entry's `downloadUrl` goes through it too: a
/// hand-edited or compromised index cannot steer the installer at
/// `http://` or `file://`.
fn gate_url(url: &str, what: &str) -> Result<(), String> {
    let parsed = Url::parse(url).map_err(|e| format!("{what}: invalid URL {url:?}: {e}"))?;
    if policy_allows(&parsed, cfg!(debug_assertions)) {
        Ok(())
    } else {
        Err(format!("{what}: only public HTTPS URLs are allowed ({url})"))
    }
}

/// The final-URL + resolved-address re-check (#2730, defense in depth
/// under the redirect policy): the bytes must have landed inside the
/// trust policy — a plain `Client::new()` caller (the live tests build
/// their own) gets the same gate the per-hop client gives.
fn gate_response(response: &reqwest::Response, what: &str) -> Result<(), String> {
    let allow_local = cfg!(debug_assertions);
    let url = response.url();
    if !policy_allows(url, allow_local) {
        return Err(format!("{what}: redirect left the trust policy ({url})"));
    }
    gate_addr(response, what, allow_local)
}

/// The validator-resolver differential (remote.rs parity, #2730 review
/// round): the policy trusts the host BY NAME — the private-range checks
/// fire only for literal IPs — so a hostname that RESOLVES to a private
/// address would pass the URL gate. The final connection's address
/// closes the gap where the bytes actually came from; release builds
/// only (the debug relaxation is the kDebugMode parity). `no_proxy` on
/// `policy_client` keeps `remote_addr` the ORIGIN's address — under a
/// proxy it would be the proxy's hop.
fn gate_addr(
    response: &reqwest::Response,
    what: &str,
    allow_local: bool,
) -> Result<(), String> {
    if allow_local {
        return Ok(());
    }
    if let Some(addr) = response.remote_addr() {
        if !crate::themes::remote::ip_policy(&addr.ip(), false) {
            return Err(format!(
                "{what}: only public HTTPS URLs are allowed ({} resolved to {addr})",
                response.url().host_str().unwrap_or("?")
            ));
        }
    }
    Ok(())
}

/// The trust-policy client (#2730): the redirect policy re-checks EVERY
/// hop against the full policy (scheme AND host) — a public https index
/// must not bounce the archive download to plain http or, in a release
/// build, to a private/loopback host. The themes' install path rides the
/// same rule (remote.rs); the entry gate stays as defense in depth.
pub fn policy_client() -> reqwest::Client {
    let allow_local = cfg!(debug_assertions);
    reqwest::Client::builder()
        // no_proxy (remote.rs parity): the gate_addr check below reads
        // `remote_addr` — under a proxy that is the PROXY's hop, not the
        // origin the bytes came from. The index and the archives are
        // public GitHub Pages / release assets; proxying adds nothing
        // the resolved-address check could verify.
        .no_proxy()
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            // Cloned out of the attempt: the error path moves it.
            let url = attempt.url().clone();
            if policy_allows(&url, allow_local) {
                attempt.follow()
            } else {
                attempt.error(format!("redirect left the trust policy: {url}"))
            }
        }))
        .build()
        .unwrap_or_default()
}

/// Fetch the index document with one retry (M8 parity for the hop that
/// fails MOST — the archive download already retried, the index hop did
/// not, #2378). A successful fetch replaces the last-good document.
pub async fn fetch_index(client: &reqwest::Client, url: &str) -> Result<Value, String> {
    gate_url(url, "registry index")?;
    let mut last = String::from("unknown error");
    for attempt in 1..=DOWNLOAD_ATTEMPTS {
        match client.get(url).send().await {
            Ok(response) if response.status().is_success() => {
                gate_response(&response, "registry index")?;
                match response.json::<Value>().await {
                    Ok(doc) => {
                        *LAST_GOOD_INDEX.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(doc.clone());
                        return Ok(doc);
                    }
                    Err(e) => last = format!("index is not JSON: {e}"),
                }
            }
            Ok(response) => last = format!("HTTP {}", response.status()),
            Err(e) => last = format!("GET {url}: {e}"),
        }
        if attempt < DOWNLOAD_ATTEMPTS {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    Err(format!("{last} (after {DOWNLOAD_ATTEMPTS} attempts)"))
}

/// The last-good index document, when a previous fetch stored one
/// (#2378) — the failed-refresh fallback.
pub fn last_good_index() -> Option<Value> {
    LAST_GOOD_INDEX
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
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
    parse_index_with_stats(doc, platform).0
}

/// Parse with the stats (#2378): every drop carries its reason, and the
/// document-level failures are distinguishable — a missing `extensions`
/// array is BROKEN; a foreign schema is INCOMPATIBLE (the caller's
/// error, surfaced through the empty list plus the schema row).
pub fn parse_index_with_stats(
    doc: &Value,
    platform: &str,
) -> (Vec<MarketplaceEntry>, IndexParseStats) {
    let schema = doc.get("schema").and_then(Value::as_i64);
    let Some(objects) = doc.get("extensions").and_then(Value::as_array) else {
        return (
            Vec::new(),
            IndexParseStats {
                schema,
                broken: true,
                ..Default::default()
            },
        );
    };
    let parsed = objects.len();
    if schema != Some(SUPPORTED_SCHEMA) {
        return (
            Vec::new(),
            IndexParseStats {
                schema,
                parsed,
                ..Default::default()
            },
        );
    }
    let mut out = Vec::new();
    let mut dropped: Vec<String> = Vec::new();
    for (index, entry) in objects.iter().enumerate() {
        let Some(id) = entry.get("id").and_then(Value::as_str) else {
            dropped.push(format!("#{index} — no id"));
            continue;
        };
        if entry.get("yanked").and_then(Value::as_bool) == Some(true) {
            dropped.push(format!("{id} — yanked"));
            continue;
        }
        let Some(build) = entry.get("platforms").and_then(|p| p.get(platform)) else {
            dropped.push(format!("{id} — no build for {platform}"));
            continue;
        };
        let Some(download_url) = build.get("downloadUrl").and_then(Value::as_str) else {
            dropped.push(format!("{id} — no downloadUrl"));
            continue;
        };
        let sha256 = match build.get("sha256").and_then(Value::as_str) {
            Some(sha) if !sha.trim().is_empty() => sha.trim().to_owned(),
            _ => {
                dropped.push(format!("{id} — no sha256"));
                continue;
            }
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
    let kept = out.len();
    (
        out,
        IndexParseStats {
            schema,
            parsed,
            kept,
            dropped,
            ..Default::default()
        },
    )
}

/// Download with one retry (M8): a blip fails the attempt, the backoff
/// waits, the second failure is the error.
pub async fn download(client: &reqwest::Client, url: &str, dest: &Path) -> Result<(), String> {
    // #2730: the entry's archive URL rides the trust gate — the index is
    // data, not an instruction.
    gate_url(url, "archive URL")?;
    let mut last = String::from("no attempt made");
    for attempt in 1..=DOWNLOAD_ATTEMPTS {
        match client.get(url).send().await {
            Ok(response) if response.status().is_success() => {
                gate_response(&response, "archive URL")?;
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
    // #2730: the index URL rides the trust gate like every marketplace URL.
    gate_url(index_url, "registry index")?;
    let response = client
        .get(index_url)
        .send()
        .await
        .map_err(|e| format!("registry index: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("registry index: HTTP {}", response.status()));
    }
    gate_response(&response, "registry index")?;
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

    /// #2378: every drop carries its reason — the tab distinguishes
    /// empty from broken from incompatible, and the drops stay visible.
    #[test]
    fn the_parse_stats_carry_every_drop_reason() {
        let doc = json!({
            "schema": 1,
            "extensions": [
                {"id": "querya.good", "platforms": {"linux-x64": {"downloadUrl": "https://e.test/g.zip", "sha256": "abc"}}},
                {"id": "querya.yanked", "yanked": true, "platforms": {"linux-x64": {"downloadUrl": "https://e.test/y.zip", "sha256": "d"}}},
                {"id": "querya.other-platform", "platforms": {"windows-x64": {"downloadUrl": "https://e.test/o.zip", "sha256": "e"}}},
                {"id": "querya.no-url", "platforms": {"linux-x64": {"sha256": "f"}}},
                {"platforms": {"linux-x64": {"downloadUrl": "https://e.test/n.zip", "sha256": "1"}}},
                {"id": "querya.no-sha", "platforms": {"linux-x64": {"downloadUrl": "https://e.test/s.zip", "sha256": " "}}}
            ]
        });
        let (entries, stats) = parse_index_with_stats(&doc, "linux-x64");
        assert_eq!(stats.parsed, 6);
        assert_eq!(stats.kept, entries.len());
        assert_eq!(stats.kept, 1);
        assert!(stats.dropped.contains(&"querya.yanked — yanked".to_owned()));
        assert!(stats
            .dropped
            .contains(&"querya.other-platform — no build for linux-x64".to_owned()));
        assert!(stats
            .dropped
            .contains(&"querya.no-url — no downloadUrl".to_owned()));
        assert!(stats.dropped.contains(&"#4 — no id".to_owned()));
        assert!(stats
            .dropped
            .contains(&"querya.no-sha — no sha256".to_owned()));
        assert!(!stats.broken);
        assert_eq!(stats.schema, Some(1));
    }

    #[test]
    fn broken_and_incompatible_documents_are_distinguishable() {
        // BROKEN: the document carries no extensions array at all.
        let broken = json!({"schema": 1});
        let (_, stats) = parse_index_with_stats(&broken, "linux-x64");
        assert!(stats.broken);
        assert_eq!(stats.parsed, 0);
        assert!(stats.dropped.is_empty());

        // INCOMPATIBLE: a real document, a foreign schema.
        let foreign = json!({"schema": 2, "extensions": [{"id": "q.x"}]});
        let (entries, stats) = parse_index_with_stats(&foreign, "linux-x64");
        assert!(!stats.broken);
        assert_eq!(stats.schema, Some(2));
        assert_eq!(stats.parsed, 1);
        assert!(entries.is_empty());
        assert!(stats.dropped.is_empty());
    }

    /// #2378: the last-good cache round-trips — a failed refresh falls
    /// back to it (the static is module-private; the test owns it).
    #[test]
    fn the_last_good_cache_round_trips() {
        let previous = last_good_index();
        *LAST_GOOD_INDEX.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(json!({"schema": 1, "extensions": []}));
        assert_eq!(
            last_good_index(),
            Some(json!({"schema": 1, "extensions": []}))
        );
        *LAST_GOOD_INDEX.lock().unwrap_or_else(|e| e.into_inner()) = previous;
    }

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

    /// #2730: the marketplace trust gate — the index and the archive URL
    /// ride the themes' HTTPS policy; a hand-edited index cannot steer
    /// the installer at plain http or file://.
    #[test]
    fn the_trust_gate_rejects_non_https() {
        assert!(gate_url(
            "https://queryahub.github.io/extensions/index.json",
            "index"
        )
        .is_ok());
        let http = gate_url("http://example.com/index.json", "index");
        assert!(http.is_err(), "plain http must not ride: {http:?}");
        let file = gate_url("file:///opt/index.json", "index");
        assert!(file.is_err(), "file:// must not ride: {file:?}");
        assert!(gate_url("not a url", "index").is_err());
    }

    /// The localhost/private relaxation is the debug-build half of
    /// `policy_allows` — the shared rule, pinned with an explicit flag.
    #[test]
    fn the_trust_policy_relaxes_only_with_allow_local() {
        let localhost = Url::parse("https://localhost:8080/index.json").unwrap();
        assert!(policy_allows(&localhost, true));
        assert!(!policy_allows(&localhost, false));
        assert!(policy_allows(
            &Url::parse("https://example.com/index.json").unwrap(),
            false
        ));
    }

    /// #2730 wiring: the gate rejects BEFORE the request goes out — no
    /// socket, no retry loop.
    #[tokio::test]
    async fn fetch_index_gates_before_the_request() {
        let err = fetch_index(&reqwest::Client::new(), "http://example.test/i.json")
            .await
            .expect_err("the http index must not ride");
        assert!(err.contains("only public HTTPS"), "{err}");
    }

    /// #2730 review round: the validator-resolver differential — a final
    /// connection from a LOCAL address is caught by the address check in
    /// the release shape; the debug relaxation lets it through. The URL
    /// gate stays https-only even in debug, so the local ride exercises
    /// `gate_addr` alone — the listener stands in for a hostname that
    /// RESOLVES private.
    #[tokio::test]
    async fn the_resolved_address_check_closes_the_hostname_gap() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n")
                .await;
        });

        // no_proxy: the check reads the ORIGIN's address, never a proxy's.
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let response = client
            .get(format!("http://127.0.0.1:{port}/index.json"))
            .send()
            .await
            .expect("the local ride answers");
        // The release shape: the loopback address is a local shape — caught.
        let err = gate_addr(&response, "registry index", false)
            .expect_err("release rejects the loopback origin");
        assert!(err.contains("resolved to"), "{err}");
        // The debug shape: the kDebugMode relaxation lets it through.
        assert!(gate_addr(&response, "registry index", true).is_ok());

        server.abort();
    }
}
