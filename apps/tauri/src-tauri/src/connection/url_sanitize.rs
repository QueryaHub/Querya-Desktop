//! Pasted connection URLs may carry userinfo (`scheme://user:password@host/…`).
//! Profiles persist the `host` column and sessions Debug-print theirs, so the
//! credentials must not survive the form intake (#2021):
//!
//! - [`strip_userinfo`] removes `user[:password]@` from a URL before persisting;
//! - [`url_creds`] extracts the pair (percent-**decoded**, so the keyring holds
//!   the secret exactly as it would be typed) for the keyring path;
//! - [`with_password`] re-inserts userinfo (percent-**encoded**) on reconnect.
//!
//! String surgery over full URL parsing on purpose: the scheme stays whatever
//! the user typed (`mongodb+srv`, `rediss`, …) and a half-pasted URL still
//! round-trips into the driver's own parser instead of failing here.
//!
//! Accepted leak (documented per #2021 review): a literal `/` inside the
//! USERNAME (`postgres://a/b:c@h`) fails the fallback's colon-before-slash
//! guard and passes through unstripped — every driver's own parser cuts the
//! authority at that same `/`, so the credential would leak into the path
//! there too. An exotic enough shape that the URL round-trip beats guessing.

/// True when the pasted value is a full connection URL (not a bare host).
pub fn is_url(raw: &str) -> bool {
    raw.contains("://")
}

/// Split a URL into `(userinfo, host_and_tail)`, where `host_and_tail` keeps
/// everything after the cutting `@` (host, port, path, query) and `userinfo`
/// is empty for credential-free URLs.
///
/// The standard authority ends at the first `/`, `?` or `#`; the `@` is the
/// LAST one in it (an escaped password may contain `@`). When no `@` sits in
/// that span, an unencoded `/` or `?` in the password pushed the real `@`
/// past the delimiter — fall back to the last `@` that leaves a non-empty,
/// whitespace-free host.
fn userinfo_and_tail(raw: &str) -> Option<(&str, &str)> {
    let scheme_end = raw.find("://")?;
    let authority_start = scheme_end + "://".len();
    let rest = &raw[authority_start..];
    let delim = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..delim];
    if let Some(at) = authority.rfind('@') {
        // Everything after the cutting '@' is host + path + query.
        return Some((&rest[..at], &rest[at + "@".len()..]));
    }
    // Fallback: cut at the last '@' anywhere in the remainder. The tail then
    // starts at the real host; everything before it is userinfo. Fire only
    // for a genuine `user:password` pushed past the delimiter: the ':' must
    // come BEFORE the first '/' of the userinfo (`u:p/ss` yes, `path/x:y`
    // no), and an '@' in the plain path stays untouched (`redis://h/2@x`).
    let at = rest.rfind('@')?;
    let userinfo = &rest[..at];
    let host_and_tail = &rest[at + "@".len()..];
    let colon = userinfo.find(':')?;
    if userinfo.find('/').is_some_and(|slash| slash < colon)
        || host_and_tail.is_empty()
        || host_and_tail.contains(char::is_whitespace)
    {
        return None;
    }
    Some((userinfo, host_and_tail))
}

/// Cut `user[:password]@` from a pasted URL, keeping scheme, host, port,
/// path and query untouched. Bare hosts and userinfo-free URLs pass through.
pub fn strip_userinfo(raw: &str) -> String {
    if !is_url(raw) {
        return raw.to_owned();
    }
    let Some((userinfo, host_and_tail)) = userinfo_and_tail(raw) else {
        return raw.to_owned();
    };
    if userinfo.is_empty() {
        return raw.to_owned();
    }
    let scheme_end = raw.find("://").expect("checked by is_url");
    format!("{}{}", &raw[..scheme_end + "://".len()], host_and_tail)
}

/// The userinfo pair of a pasted URL, if present: `(username, password)` with
/// empty parts as `None`, percent-**decoded** so the keyring holds the secret
/// as typed. `None` when the value is a bare host or has no userinfo at all.
pub fn url_creds(raw: &str) -> Option<(Option<String>, Option<String>)> {
    if !is_url(raw) {
        return None;
    }
    let (userinfo, _) = userinfo_and_tail(raw)?;
    if userinfo.is_empty() {
        return None;
    }
    let (user, password) = userinfo.split_once(':').unwrap_or((userinfo, ""));
    let user = (!user.is_empty()).then(|| pct_decode(user));
    let password = (!password.is_empty()).then(|| pct_decode(password));
    if user.is_none() && password.is_none() {
        return None;
    }
    Some((user, password))
}

/// Re-insert userinfo into a credential-free URL so a resolved password
/// (keyring or typed) can travel with the stored host on reconnect.
/// Any userinfo already present is replaced; `user: None` (or empty) yields
/// the redis-style `:password@` form. Both parts are percent-encoded — the
/// same charset as the builders in `redis.rs`/`mongo.rs` (`%XX` over
/// unreserved `A-Za-z0-9-._~`).
pub fn with_password(raw: &str, user: Option<&str>, password: &str) -> String {
    let Some(scheme_end) = raw.find("://") else {
        return raw.to_owned();
    };
    let authority_start = scheme_end + "://".len();
    let rest = &raw[authority_start..];
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(auth_end);
    let host_part = match authority.rfind('@') {
        Some(at) => &authority[at + "@".len()..],
        None => authority,
    };
    let user = user.filter(|s| !s.is_empty()).map(pct_encode);
    format!(
        "{}{}:{}@{}{}",
        &raw[..authority_start],
        user.as_deref().unwrap_or(""),
        pct_encode(password),
        host_part,
        tail
    )
}

/// #2101 follow-up (Flutter `injectUriPasswordIfMissing` parity): the
/// persisted URI keeps its userinfo user but gains the effective password
/// when the userinfo carries one without a password — the stored form of a
/// URI-typed connection then travels with the secret the keyring holds.
/// A `None`/empty password, a userinfo-free URL, or one that already
/// carries a password passes through unchanged.
pub fn inject_uri_password_if_missing(uri: &str, password: Option<&str>) -> String {
    let Some(password) = password.filter(|p| !p.trim().is_empty()) else {
        return uri.to_owned();
    };
    let Some((userinfo, _)) = userinfo_and_tail(uri) else {
        return uri.to_owned();
    };
    if userinfo.is_empty() {
        return uri.to_owned();
    }
    let (user, pass) = userinfo.split_once(':').unwrap_or((userinfo, ""));
    if !pass.is_empty() {
        return uri.to_owned();
    }
    with_password(uri, Some(user), password)
}

/// #2412: drop the userinfo password, keeping the user (`bob:pw@` →
/// `bob@`); a password-only userinfo (`:pw@`, redis-style) loses the
/// whole userinfo. A userinfo-free URI passes through unchanged — the
/// keyring clear must not leave the secret in a persisted URI.
pub fn without_password(raw: &str) -> String {
    let Some((userinfo, host_and_tail)) = userinfo_and_tail(raw) else {
        return raw.to_owned();
    };
    if userinfo.is_empty() {
        return raw.to_owned();
    }
    let scheme_end = raw.find("://").expect("checked by is_url");
    let kept = match userinfo.split_once(':') {
        Some((user, _)) if !user.is_empty() => format!("{user}@"),
        _ => String::new(),
    };
    format!(
        "{}{kept}{}",
        &raw[..scheme_end + "://".len()],
        host_and_tail
    )
}

/// Percent-encode everything outside the URL userinfo unreserved set.
///
/// Existing valid `%XX` escapes pass through untouched — the keyring may
/// hold entries written before `url_creds` started decoding (#2021 review),
/// and re-encoding those would double the `%`. A password that literally
/// contains `%40` typed raw therefore travels as `%40` (decodes to `@` on
/// the far side); the URL-creds path decodes first, so both sources land on
/// the same wire form.
fn pct_encode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && hex_val(bytes[i + 1]).is_some()
            && hex_val(bytes[i + 2]).is_some()
        {
            out.push_str(&s[i..i + 3]);
            i += 3;
            continue;
        }
        match bytes[i] {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(bytes[i] as char);
            }
            _ => out.push_str(&format!("%{:02X}", bytes[i])),
        }
        i += 1;
    }
    out
}

/// Percent-decode `%XX` escapes back to bytes (UTF-8, lossy). Invalid escapes
/// pass through literally, so already-decoded text round-trips unchanged.
fn pct_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(h << 4 | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_removes_userinfo_and_keeps_the_rest() {
        assert_eq!(
            strip_userinfo("postgres://user:s3cret@db.example.com:5432/app?sslmode=require"),
            "postgres://db.example.com:5432/app?sslmode=require"
        );
        assert_eq!(strip_userinfo("mysql://u:p@h:3306/db"), "mysql://h:3306/db");
        // Password-only userinfo (redis ACL style).
        assert_eq!(strip_userinfo("redis://:pw@h:6379/2"), "redis://h:6379/2");
        assert_eq!(
            strip_userinfo("mongodb+srv://u:p@cluster0.abc.mongodb.net/?retryWrites=true"),
            "mongodb+srv://cluster0.abc.mongodb.net/?retryWrites=true"
        );
    }

    /// #2412 — the clear must not leave the secret in the URI: drop the
    /// password, keep the user; a password-only userinfo loses it all.
    #[test]
    fn without_password_drops_the_secret_keeps_the_user() {
        assert_eq!(
            without_password("postgres://bob:s3cret@db.example.com:5432/app?sslmode=require"),
            "postgres://bob@db.example.com:5432/app?sslmode=require"
        );
        assert_eq!(without_password("redis://:pw@h:6379/2"), "redis://h:6379/2");
        // Userinfo-free and bare hosts pass through.
        assert_eq!(without_password("postgres://h/app"), "postgres://h/app");
        assert_eq!(without_password("db.example.com"), "db.example.com");
    }

    #[test]
    fn strip_passes_through_hosts_and_credential_free_urls() {
        assert_eq!(strip_userinfo("db.example.com"), "db.example.com");
        assert_eq!(
            strip_userinfo("postgres://db.example.com/app"),
            "postgres://db.example.com/app"
        );
        assert_eq!(strip_userinfo(""), "");
    }

    /// #2101 follow-up — the Flutter `injectUriPasswordIfMissing` parity.
    #[test]
    fn inject_uri_password_fills_a_missing_userinfo_password() {
        // A user without a password gains the effective one, percent-encoded.
        assert_eq!(
            inject_uri_password_if_missing("mongodb://bob@h:27017/db?replicaSet=rs0", Some("p@ss")),
            "mongodb://bob:p%40ss@h:27017/db?replicaSet=rs0"
        );
        // An already-carrying password passes through as typed.
        assert_eq!(
            inject_uri_password_if_missing("postgres://bob:op@db/app", Some("pw")),
            "postgres://bob:op@db/app"
        );
        // No userinfo, no password — unchanged.
        assert_eq!(
            inject_uri_password_if_missing("redis://h:6379/0", Some("pw")),
            "redis://h:6379/0"
        );
        assert_eq!(
            inject_uri_password_if_missing("mongodb://bob@h/db", None),
            "mongodb://bob@h/db"
        );
        assert_eq!(
            inject_uri_password_if_missing("mongodb://bob@h/db", Some("   ")),
            "mongodb://bob@h/db"
        );
        // A pre-encoded user stays on the wire as written.
        assert_eq!(
            inject_uri_password_if_missing("postgres://bo%40b@h/db", Some("pw")),
            "postgres://bo%40b:pw@h/db"
        );
    }

    #[test]
    fn strip_handles_unencoded_slash_in_password() {
        // The password contains a literal '/': the authority delimiter scan
        // misses the '@', so the fallback must still cut it out (#2021 review).
        assert_eq!(strip_userinfo("postgres://u:p/ss@h/db"), "postgres://h/db");
        // …but an '@' in the PATH with no `user:password` structure is not
        // userinfo — the URL passes through untouched.
        assert_eq!(strip_userinfo("redis://h/2@x"), "redis://h/2@x");
        // A ':' AFTER the first '/' means the '@' belongs to the path, not
        // to userinfo (`db/app:x@y` keeps its shape) — review tightening.
        assert_eq!(
            strip_userinfo("postgres://db/app:x@y"),
            "postgres://db/app:x@y"
        );
    }

    #[test]
    fn with_password_is_idempotent_for_encoded_secrets() {
        // Keyring entries written before url_creds started decoding hold the
        // percent-encoded form; re-encoding must not double the '%'.
        let encoded = with_password("redis://h:6379/2", None, "p%40ss");
        assert_eq!(encoded, "redis://:p%40ss@h:6379/2");
        // The unencoded form encodes once — both land on the same wire value.
        assert_eq!(with_password("redis://h:6379/2", None, "p@ss"), encoded);
    }

    #[test]
    fn creds_split_user_and_password() {
        assert_eq!(
            url_creds("postgres://user:s3cret@db/app"),
            Some((Some("user".into()), Some("s3cret".into())))
        );
        // Password-only userinfo.
        assert_eq!(
            url_creds("redis://:pw@h:6379/2"),
            Some((None, Some("pw".into())))
        );
        // User without password → password None (keyring/typed path wins).
        assert_eq!(
            url_creds("postgres://bob@db/app"),
            Some((Some("bob".into()), None))
        );
        assert_eq!(url_creds("db.example.com"), None);
        assert_eq!(url_creds("postgres://db.example.com/app"), None);
    }

    #[test]
    fn creds_are_percent_decoded_for_the_keyring() {
        // What the keyring stores must equal what the user would type:
        // %40 → '@', %3A → ':'.
        assert_eq!(
            url_creds("postgres://bob:p%40ss%3Aword@db/app"),
            Some((Some("bob".into()), Some("p@ss:word".into())))
        );
    }

    #[test]
    fn with_password_reinserts_userinfo_for_reconnect() {
        // A stored (stripped) host + keyring password must rebuild the
        // connect URL the driver's parser accepts.
        assert_eq!(
            with_password("redis://h:6379/2", None, "pw"),
            "redis://:pw@h:6379/2"
        );
        assert_eq!(
            with_password("mongodb://h:27017/db?retryWrites=true", Some("bob"), "p@ss"),
            "mongodb://bob:p%40ss@h:27017/db?retryWrites=true"
        );
        // Existing userinfo is replaced, not stacked.
        assert_eq!(
            with_password("postgres://old:op@db/app", Some("new"), "pw"),
            "postgres://new:pw@db/app"
        );
        // Bare hosts pass through (the builders handle those).
        assert_eq!(
            with_password("db.example.com", None, "pw"),
            "db.example.com"
        );
    }

    #[test]
    fn escaped_at_in_password_does_not_confuse_the_authority_split() {
        // The password keeps a literal '@' — rfind must cut at the LAST one,
        // leaving `host` intact.
        assert_eq!(
            strip_userinfo("redis://default:p@ss@h:6379/0"),
            "redis://h:6379/0"
        );
        assert_eq!(
            url_creds("redis://default:p@ss@h:6379/0"),
            Some((Some("default".into()), Some("p@ss".into())))
        );
    }

    #[test]
    fn pct_round_trip() {
        // A bare "%40" is NOT in the list: the idempotent encoder (review on
        // #2021) reads it as an already-encoded '@' — that is the documented
        // trade-off, covered by `with_password_is_idempotent_for_encoded_secrets`.
        for s in ["", "p@ss:word/", "plain", "%zz", "100%", "ключ", "a b%c"] {
            assert_eq!(pct_decode(&pct_encode(s)), s, "round trip failed for {s:?}");
        }
    }
}
