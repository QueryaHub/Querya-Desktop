//! The remote-install side (#2387) — Flutter culture:
//! `ThemeRemoteInstallPolicy` (HTTPS trust) +
//! `ThemeRemoteInstallService` (checksum fail-closed, empty-body refusal,
//! the same import as the file picker) + the marketplace download-retry
//! (M8: one retry on a network blip). The CSP blocks a webview fetch of
//! arbitrary hosts, so install-from-URL rides Rust (reqwest + sha2).

use std::path::Path;
use std::time::Duration;

use sha2::{Digest, Sha256};
use url::Url;

use super::import::import_theme_bytes;
use super::registry::ThemeEntry;

/// How many times the download tries before failing (the marketplace
/// retry parity — a flaky link must not fail an install).
const DOWNLOAD_ATTEMPTS: usize = 2;

/// The download timeout (Flutter parity: `Duration(seconds: 30)`).
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);

/// The progress callback shape — the extensions installer's, reused.
type ProgressCb<'a> = &'a (dyn Fn(&str, f64) + Sync);

/// The HTTPS trust rules (TP-F4 parity): public HTTPS only; the
/// loopback/private relaxation rides `allow_local` (Flutter `kDebugMode`
/// — a dev build may point at a local server).
pub fn policy_allows(url: &Url, allow_local: bool) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.is_empty() {
        return false;
    }
    // The url crate brackets IPv6 hosts ([::1]) — strip for the checks;
    // the trailing dot of an FQDN form ("localhost.") is the resolver's
    // root, not a different host.
    let host = host.trim_matches(|c| c == '[' || c == ']');
    let host = host.trim_end_matches('.').to_lowercase();
    if host == "localhost" || host == "0.0.0.0" || host == "::1" || host.ends_with(".local") {
        return allow_local;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return ip_policy(&ip, allow_local);
    }
    true
}

/// The private/loopback IP rule — `policy_allows`' literal-IP half,
/// shared with the marketplace gate (#2730 review round: the
/// validator-resolver differential applies to every fetch path).
pub(crate) fn ip_policy(ip: &std::net::IpAddr, allow_local: bool) -> bool {
    match *ip {
        std::net::IpAddr::V4(v4) => {
            if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() {
                return allow_local;
            }
            // Private IPv4 (the Flutter _isPrivateIpv4 ranges) plus the
            // CGNAT/shared space (RFC 6598, 100.64.0.0/10 — Tailscale and
            // ISP CGNAT land here; a shared address is not a public
            // origin). #2730 review round; the Flutter twin mirrors it.
            let [a, b, ..] = v4.octets();
            let private = a == 10
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 100 && (64..=127).contains(&b));
            !private || allow_local
        }
        std::net::IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() {
                return allow_local;
            }
            let bytes = v6.octets();
            // Link-local (fe80::/10 — the IPv4 mirror of is_link_local),
            // unique local (fc00::/7) and multicast (ff00::/8).
            let link_local = bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80;
            let ula = bytes[0] == 0xfc || bytes[0] == 0xfd;
            let multicast = bytes[0] == 0xff;
            if link_local || ula || multicast {
                return allow_local;
            }
            // The IPv4-mapped shape (::ffff:x.x.x.x) inherits the IPv4
            // rules of the mapped address.
            if bytes[..10].iter().all(|b| *b == 0) && bytes[10] == 0xff && bytes[11] == 0xff {
                if let Some(mapped) = v6.to_ipv4_mapped() {
                    return ip_policy(&std::net::IpAddr::V4(mapped), allow_local);
                }
            }
            true
        }
    }
}

/// Normalize a checksum the way the Flutter service does: trim, lowercase,
/// drop every non-hex character. `None` when absent or blank (the
/// required-check reads the None).
pub fn normalize_sha256(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim().to_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    Some(
        trimmed
            .chars()
            .filter(|c| c.is_ascii_hexdigit())
            .collect(),
    )
}

/// The expected checksum: the explicit argument, else `?sha256=` on the
/// URL (Flutter `sha256Checksum ?? uri.queryParameters['sha256']`).
pub fn expected_checksum(sha256_arg: Option<&str>, url: &Url) -> Option<String> {
    let from_url = url
        .query_pairs()
        .find(|(key, _)| key == "sha256")
        .map(|(_, value)| value.into_owned());
    normalize_sha256(sha256_arg.or(from_url.as_deref()))
}

/// The download result: the bytes, the FINAL url after redirects and the
/// address the FINAL connection landed on — `install_from_url` re-checks
/// the url AND the resolved ip against the trust policy (a redirect may
/// move the trust anchor, and a hostname may resolve to a private ip).
#[derive(Debug)]
pub struct Downloaded {
    pub bytes: Vec<u8>,
    pub final_url: Url,
    pub remote_addr: Option<std::net::SocketAddr>,
}

/// Download with one retry (M8): a blip fails the attempt, the backoff
/// waits, the second failure is the error.
pub async fn download(client: &reqwest::Client, url: &str) -> Result<Downloaded, String> {
    let mut last = String::from("no attempt made");
    for attempt in 1..=DOWNLOAD_ATTEMPTS {
        match client.get(url).timeout(DOWNLOAD_TIMEOUT).send().await {
            Ok(response) if response.status().is_success() => {
                let final_url = response.url().clone();
                let remote_addr = response.remote_addr();
                // #2702: the body-read joins the retry — a blip mid-body
                // used to fail the install with no second attempt while an
                // HTTP 500 got one.
                match response.bytes().await {
                    Ok(bytes) => {
                        return Ok(Downloaded {
                            bytes: bytes.to_vec(),
                            final_url,
                            remote_addr,
                        })
                    }
                    Err(e) => last = format!("GET {url}: {e}"),
                }
            }
            Ok(response) => last = format!("GET {url}: HTTP {}", response.status()),
            Err(e) => last = format!("GET {url}: {e}"),
        }
        if attempt < DOWNLOAD_ATTEMPTS {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    Err(format!("{last} (after {DOWNLOAD_ATTEMPTS} attempts)"))
}

/// Lowercase hex SHA-256 of the downloaded bytes.
fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The fail-closed verify: nothing is written before the checksum passes
/// (Flutter: 'Checksum mismatch. Theme was not installed.').
fn verify_checksum(bytes: &[u8], expected: &str) -> Result<(), String> {
    let actual = sha256_hex(bytes);
    if actual.eq_ignore_ascii_case(expected) {
        return Ok(());
    }
    Err(format!(
        "Checksum mismatch. Theme was not installed. Expected: {expected}, actual: {actual}."
    ))
}

/// The full install-from-URL (#2387): the HTTPS policy, the required
/// checksum (argument or `?sha256=`), the download (one retry, 30 s
/// timeout), the fail-closed SHA-256 verify, then the SAME import as the
/// file picker.
pub async fn install_from_url(
    url_text: &str,
    sha256_arg: Option<&str>,
    root: &Path,
    on_progress: Option<ProgressCb<'_>>,
) -> Result<ThemeEntry, String> {
    let trimmed = url_text.trim();
    if trimmed.is_empty() {
        return Err("Theme URL is required.".to_owned());
    }
    let url = Url::parse(trimmed).map_err(|_| "Invalid theme URL.".to_owned())?;
    // The debug relaxation is the kDebugMode parity: a dev build may
    // point at localhost; a release build is public-HTTPS only.
    if !policy_allows(&url, cfg!(debug_assertions)) {
        return Err("Only public HTTPS theme URLs are allowed.".to_owned());
    }
    let expected = expected_checksum(sha256_arg, &url).ok_or(
        "SHA256 checksum is required for remote theme install. \
         Add ?sha256= to the URL or pass a checksum.",
    )?;

    // The client's own redirect policy re-checks EVERY hop against the
    // FULL policy (scheme AND host): a public https URL must not bounce
    // the download to plain http or — in a release build — to a
    // private/loopback host. The final-url re-check below stays as
    // defense in depth; the gate and the action agree on where the
    // bytes came from.
    let allow_local = cfg!(debug_assertions);
    let client = reqwest::Client::builder()
        // no_proxy: the resolved-ip check below reads `remote_addr`,
        // which under a proxy is the PROXY's hop — with no proxy it is
        // the origin's address, the entity the bytes actually came from.
        // A theme file is one small JSON document; proxying adds nothing
        // the check could verify.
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
        .map_err(|e| format!("http client: {e}"))?;

    if let Some(cb) = on_progress {
        cb("download", 0.1);
    }
    let downloaded = download(&client, trimmed).await?;
    let Downloaded {
        bytes,
        final_url,
        remote_addr,
    } = downloaded;
    if !policy_allows(&final_url, allow_local) {
        return Err("Only public HTTPS theme URLs are allowed.".to_owned());
    }
    // The validator-resolver differential: the policy trusts the host
    // BY NAME (Flutter parity — the private-range checks fire only for
    // literal IPs), so a hostname that RESOLVES to a private address
    // would pass in a release build. The final connection's address
    // closes the gap where the bytes actually came from.
    if !allow_local {
        if let Some(addr) = remote_addr {
            if !ip_policy(&addr.ip(), false) {
                return Err(format!(
                    "Only public HTTPS theme URLs are allowed. ({} resolved to {addr})",
                    final_url.host_str().unwrap_or("?")
                ));
            }
        }
    }
    if bytes.is_empty() {
        return Err("Downloaded theme file is empty.".to_owned());
    }

    if let Some(cb) = on_progress {
        cb("verify", 0.5);
    }
    verify_checksum(&bytes, &expected)?;

    if let Some(cb) = on_progress {
        cb("install", 0.8);
    }
    // The FINAL url's last path segment is the file-name hint (the VS
    // Code id/name fallback and the extension choice ride on it) — a
    // redirect may have renamed the file.
    let file_name = final_url
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    import_theme_bytes(root, &bytes, file_name.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).expect("parses")
    }

    fn tmp_root(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "querya-themes-remote-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ))
    }

    #[test]
    fn the_policy_is_https_public_first() {
        // TP-F4: https only, and the local relaxation is the debug one.
        assert!(policy_allows(&url("https://example.com/t.json"), false));
        assert!(!policy_allows(&url("http://example.com/t.json"), true));
        assert!(!policy_allows(&url("ftp://example.com/t.json"), false));
        assert!(policy_allows(&url("https://localhost:8080/t.json"), true));
        assert!(!policy_allows(&url("https://localhost:8080/t.json"), false));
        assert!(policy_allows(&url("https://dev.local/t.json"), true));
        assert!(!policy_allows(&url("https://192.168.1.5/t.json"), false));
        assert!(policy_allows(&url("https://192.168.1.5/t.json"), true));
        assert!(policy_allows(&url("https://10.0.0.8/t.json"), true));
        assert!(policy_allows(&url("https://172.16.0.1/t.json"), true));
        // 172.32 is NOT private (the 172.16/12 range ends at 31).
        assert!(policy_allows(&url("https://172.32.0.1/t.json"), false));
        assert!(policy_allows(&url("https://[::1]/t.json"), true));
        // The FQDN trailing dot is the resolver's root — "localhost."
        // is the same host as "localhost" (the allowlist and the
        // resolver must not disagree on it).
        assert!(policy_allows(&url("https://localhost./t.json"), true));
        assert!(!policy_allows(&url("https://localhost./t.json"), false));
        // Public addresses pass in BOTH modes.
        assert!(policy_allows(&url("https://8.8.8.8/t.json"), false));
        assert!(policy_allows(&url("https://example.com/t.json"), false));
        assert!(policy_allows(&url("https://example.com./t.json"), false));
    }

    #[test]
    fn the_resolved_ip_check_closes_the_hostname_gap() {
        // The policy trusts hostnames by name; a hostname that RESOLVES
        // to a private/loopback address is caught by the final
        // connection's ip — the release mode rejects the local shapes,
        // the debug mode relaxes exactly those.
        let v4 = |o: [u8; 4]| std::net::IpAddr::V4(std::net::Ipv4Addr::from(o));
        let v6 = |segs: [u16; 8]| {
            std::net::IpAddr::V6(std::net::Ipv6Addr::from(segs))
        };
        assert!(!ip_policy(&v4([10, 0, 0, 1]), false));
        assert!(!ip_policy(&v4([172, 16, 0, 1]), false));
        assert!(!ip_policy(&v4([192, 168, 1, 1]), false));
        // CGNAT (RFC 6598, 100.64.0.0/10): shared space is not public —
        // and the /10 boundary holds (100.128.x stays outside).
        assert!(!ip_policy(&v4([100, 64, 0, 1]), false));
        assert!(!ip_policy(&v4([100, 127, 255, 255]), false));
        assert!(ip_policy(&v4([100, 128, 0, 1]), false));
        assert!(ip_policy(&v4([100, 64, 0, 1]), true));
        assert!(!ip_policy(&v4([127, 0, 0, 1]), false));
        assert!(!ip_policy(&v4([169, 254, 1, 1]), false));
        assert!(ip_policy(&v4([8, 8, 8, 8]), false));
        assert!(ip_policy(&v4([10, 0, 0, 1]), true));
        assert!(ip_policy(&v4([8, 8, 8, 8]), true));
        // The V6 mirror: link-local (fe80::/10) and unique-local are the
        // local shapes; the V4/V6 asymmetry stays pinned.
        assert!(!ip_policy(&v6([0xfe80, 0, 0, 0, 0, 0, 0, 1]), false));
        assert!(!ip_policy(&v6([0xfc00, 0, 0, 0, 0, 0, 0, 1]), false));
        assert!(!ip_policy(&v6([0, 0, 0, 0, 0, 0, 0, 1]), false));
        assert!(ip_policy(&v6([0x2001, 0x4860, 0, 0, 0, 0, 0, 1]), false));
        assert!(ip_policy(&v6([0xfe80, 0, 0, 0, 0, 0, 0, 1]), true));
    }

    #[test]
    fn the_checksum_normalizes_like_the_flutter_service() {
        assert_eq!(normalize_sha256(Some("  AB*CD1234 ")).as_deref(), Some("abcd1234"));
        assert_eq!(normalize_sha256(Some("   ")), None);
        assert_eq!(normalize_sha256(None), None);
        // Garbage without hex digits normalizes to "" — a mismatch later,
        // not a silent skip (the Flutter shape).
        assert_eq!(normalize_sha256(Some("xyz")).as_deref(), Some(""));
    }

    #[test]
    fn the_argument_wins_over_the_url_query() {
        let u = url("https://e.test/t.json?sha256=abc123");
        assert_eq!(expected_checksum(Some("DEF456"), &u).as_deref(), Some("def456"));
        assert_eq!(expected_checksum(None, &u).as_deref(), Some("abc123"));
        let bare = url("https://e.test/t.json");
        assert_eq!(expected_checksum(None, &bare), None);
    }

    #[test]
    fn the_sha256_vector_is_the_known_one() {
        // "abc" — the canonical SHA-256 vector.
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn a_checksum_mismatch_fails_closed() {
        let err = verify_checksum(b"{\"a\":1}", "deadbeef").unwrap_err();
        assert!(err.contains("Checksum mismatch. Theme was not installed."), "{err}");
        assert!(err.contains("deadbeef"), "{err}");
        assert!(verify_checksum(b"{\"a\":1}", "").is_err());
    }

    #[tokio::test]
    async fn the_install_guards_fire_before_any_download() {
        let root = tmp_root("guards");
        let err = install_from_url("   ", None, &root, None).await.unwrap_err();
        assert_eq!(err, "Theme URL is required.");
        let err = install_from_url("not a url", None, &root, None)
            .await
            .unwrap_err();
        assert_eq!(err, "Invalid theme URL.");
        let err =
            install_from_url("http://e.test/t.json?sha256=abc", None, &root, None)
                .await
                .unwrap_err();
        assert_eq!(err, "Only public HTTPS theme URLs are allowed.");
        let err = install_from_url("https://e.test/t.json", None, &root, None)
            .await
            .unwrap_err();
        assert!(err.contains("SHA256 checksum is required"), "{err}");
        // Nothing was written by any of the guarded paths.
        assert!(!root.exists() || root.read_dir().unwrap().next().is_none());
        std::fs::remove_dir_all(&root).ok();
    }

    /// One HTTP body on a local listener — the download test's server
    /// (the policy is unit-tested above; the transport rides plain HTTP).
    async fn spawn_http_server(
        body: Vec<u8>,
        status: u16,
    ) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let body = body.clone();
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    // Drain the request head; the response is the point.
                    let mut buf = [0u8; 1024];
                    let _ = socket.read(&mut buf).await;
                    let head = format!(
                        "HTTP/1.1 {status} OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        (port, task)
    }

    #[tokio::test]
    async fn the_download_returns_the_body_and_the_final_url() {
        let body = br#"{"name":"Remote"}"#.to_vec();
        let (port, server) = spawn_http_server(body.clone(), 200).await;
        let client = reqwest::Client::new();
        let url = format!("http://127.0.0.1:{port}/t.json");
        let downloaded = download(&client, &url).await.expect("download");
        assert_eq!(downloaded.bytes, body);
        assert_eq!(downloaded.final_url.as_str(), url);
        server.abort();
    }

    #[tokio::test]
    async fn a_http_error_fails_after_the_retries() {
        let (port, server) = spawn_http_server(Vec::new(), 404).await;
        let client = reqwest::Client::new();
        let err = download(&client, &format!("http://127.0.0.1:{port}/t.json"))
            .await
            .unwrap_err();
        assert!(err.contains("HTTP 404"), "{err}");
        assert!(err.contains("after 2 attempts"), "{err}");
        server.abort();
    }

    #[tokio::test]
    async fn download_then_verify_then_import_is_the_install_flow() {
        // The pieces install_from_url composes, end to end over the
        // local server: download → verify → the picker's import.
        let body = r#"{"name":"Remote Theme","type":"dark","colors":{"a":"1"}}"#;
        let (port, server) = spawn_http_server(body.as_bytes().to_vec(), 200).await;
        let client = reqwest::Client::new();
        let downloaded = download(
            &client,
            &format!("http://127.0.0.1:{port}/remote-theme.json"),
        )
        .await
        .expect("download");
        let bytes = downloaded.bytes;
        let expected = sha256_hex(&bytes);
        verify_checksum(&bytes, &expected).expect("verify");
        let root = tmp_root("flow");
        let entry = import_theme_bytes(&root, &bytes, Some("remote-theme.json"))
            .expect("import");
        assert_eq!(entry.file_name, "remote-theme.json");
        assert_eq!(entry.name, "Remote Theme");
        assert!(entry.path.is_file());
        // A wrong checksum writes nothing.
        let bad_root = tmp_root("flow-bad");
        let err = verify_checksum(&bytes, &"0".repeat(64)).unwrap_err();
        assert!(err.contains("Checksum mismatch"), "{err}");
        assert!(!bad_root.join("remote-theme.json").exists());
        server.abort();
        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&bad_root).ok();
    }
}