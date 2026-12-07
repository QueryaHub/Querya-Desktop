//! Pasted connection URLs may carry userinfo (`scheme://user:password@host/…`).
//! Profiles persist the `host` column and sessions Debug-print theirs, so the
//! credentials must not survive the form intake (#2021):
//!
//! - [`strip_userinfo`] removes `user[:password]@` from a URL before persisting;
//! - [`url_creds`] extracts the pair so the password can join the keyring path.
//!
//! String surgery over `Url::parse` on purpose: the scheme stays whatever the
//! user typed (`mongodb+srv`, `rediss`, …) and a half-pasted URL still round-trips
//! into the driver's own parser instead of failing here.

/// True when the pasted value is a full connection URL (not a bare host).
pub fn is_url(raw: &str) -> bool {
    raw.contains("://")
}

/// Cut `user[:password]@` from a pasted URL, keeping scheme, host, port,
/// path and query untouched. Bare hosts and userinfo-free URLs pass through.
pub fn strip_userinfo(raw: &str) -> String {
    let Some(scheme_end) = raw.find("://") else {
        return raw.to_owned();
    };
    let authority_start = scheme_end + "://".len();
    let rest = &raw[authority_start..];
    // The authority ends at the first '/', '?' or '#'.
    let auth_end = rest
        .find(['/', '?', '#'])
        .unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(auth_end);
    match authority.rfind('@') {
        // rfind: a percent-escaped password may itself contain '@'.
        Some(at) => format!(
            "{}{}{}",
            &raw[..authority_start],
            &authority[at + "@" .len()..],
            tail
        ),
        None => raw.to_owned(),
    }
}

/// Re-insert userinfo into a credential-free URL so a resolved password
/// (keyring or typed) can travel with the stored host on reconnect.
/// Any userinfo already present is replaced; `user: None` (or empty) yields
/// the redis-style `:password@` form. The password is inserted verbatim —
/// callers that percent-encode elsewhere keep their own encoding.
pub fn with_password(raw: &str, user: Option<&str>, password: &str) -> String {
    let Some(scheme_end) = raw.find("://") else {
        return raw.to_owned();
    };
    let authority_start = scheme_end + "://".len();
    let rest = &raw[authority_start..];
    let auth_end = rest
        .find(['/', '?', '#'])
        .unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(auth_end);
    let host_part = match authority.rfind('@') {
        Some(at) => &authority[at + "@" .len()..],
        None => authority,
    };
    let user = user.filter(|s| !s.is_empty()).unwrap_or("");
    format!(
        "{}{}:{}@{}{}",
        &raw[..authority_start],
        user,
        password,
        host_part,
        tail
    )
}

/// The userinfo pair of a pasted URL, if present: `(username, password)` with
/// empty parts as `None`. `None` when the value is a bare host or has no
/// userinfo at all.
pub fn url_creds(raw: &str) -> Option<(Option<String>, Option<String>)> {
    if !is_url(raw) {
        return None;
    }
    let authority_start = raw.find("://")? + "://".len();
    let rest = &raw[authority_start..];
    let auth_end = rest
        .find(['/', '?', '#'])
        .unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    let at = authority.rfind('@')?;
    let userinfo = &authority[..at];
    let (user, password) = userinfo.split_once(':').unwrap_or((userinfo, ""));
    let user = (!user.is_empty()).then(|| user.to_owned());
    let password = (!password.is_empty()).then(|| password.to_owned());
    if user.is_none() && password.is_none() {
        return None;
    }
    Some((user, password))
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
        assert_eq!(
            strip_userinfo("mysql://u:p@h:3306/db"),
            "mysql://h:3306/db"
        );
        // Password-only userinfo (redis ACL style).
        assert_eq!(strip_userinfo("redis://:pw@h:6379/2"), "redis://h:6379/2");
        assert_eq!(
            strip_userinfo("mongodb+srv://u:p@cluster0.abc.mongodb.net/?retryWrites=true"),
            "mongodb+srv://cluster0.abc.mongodb.net/?retryWrites=true"
        );
    }

    #[test]
    fn strip_passes_through_hosts_and_credential_free_urls() {
        assert_eq!(strip_userinfo("db.example.com"), "db.example.com");
        assert_eq!(strip_userinfo("postgres://db.example.com/app"), "postgres://db.example.com/app");
        assert_eq!(strip_userinfo(""), "");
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
    fn with_password_reinserts_userinfo_for_reconnect() {
        // A stored (stripped) host + keyring password must rebuild the
        // connect URL the driver's parser accepts.
        assert_eq!(
            with_password("redis://h:6379/2", None, "pw"),
            "redis://:pw@h:6379/2"
        );
        assert_eq!(
            with_password("mongodb://h:27017/db?retryWrites=true", Some("bob"), "p@ss"),
            "mongodb://bob:p@ss@h:27017/db?retryWrites=true"
        );
        // Existing userinfo is replaced, not stacked.
        assert_eq!(
            with_password("postgres://old:op@db/app", Some("new"), "pw"),
            "postgres://new:pw@db/app"
        );
        // Bare hosts pass through (the builders handle those).
        assert_eq!(with_password("db.example.com", None, "pw"), "db.example.com");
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
}