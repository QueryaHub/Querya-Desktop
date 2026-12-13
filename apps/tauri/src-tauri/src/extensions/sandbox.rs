//! OS process sandbox for extension children (#2300) — parity with the
//! Flutter stack (`SandboxLaunchCommand` / `SandboxProcessRunner`):
//! bubblewrap on Linux, `sandbox-exec` on macOS, direct launch (soft
//! isolation) on Windows or when the probe fails.
//!
//! The child never inherits the parent environment — only the explicit,
//! sanitized map (credentials ride the JSON-RPC, never env/argv).

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;

/// Soft hint via env — the Flutter runner applies the hard ulimit
/// separately; parity value from `ResourceLimits.defaultMaxOpenFiles`.
const DEFAULT_MAX_OPEN_FILES: &str = "64";

/// What a sandboxed child needs to know about itself.
#[derive(Debug, Clone)]
pub struct SandboxSpec {
    /// Per-session read-write scratch directory (the child's cwd).
    pub scratch: PathBuf,
    /// Extension root ro-bound into the sandbox, when known (manifest dir).
    pub extension_root: Option<PathBuf>,
    /// Plugin id for `QUERYA_SANDBOX_PLUGIN_ID`.
    pub plugin_id: String,
    /// Whether the sandbox shares the network namespace (#2376): the
    /// manifest's `permissions.network.mode` decides — `none` gets no
    /// sockets, everything else (including a missing block) keeps the
    /// host's share-net default the DB drivers need.
    pub network: bool,
}

/// Is bubblewrap usable here? Probe once per process — the Flutter runner
/// does `which bwrap` + a real `--ro-bind` run; a distribution without
/// user namespaces fails the probe and falls back to a direct launch.
pub fn sandbox_available() -> bool {
    #[cfg(target_os = "linux")]
    {
        static PROBE: LazyLock<bool> = LazyLock::new(|| {
            std::process::Command::new("bwrap")
                .args(["--ro-bind", "/", "/", "/bin/true"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        });
        *PROBE
    }
    #[cfg(not(target_os = "linux"))]
    {
        // macOS always has sandbox-exec; Windows defers to the runner.
        true
    }
}

/// Seatbelt (SBPL) string literal: a quote or backslash in a path must not
/// end the string and change the rule (#1590 parity).
fn seatbelt_string(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Seatbelt profile allowing network + scratch RW only, denying the host
/// home directory — the Flutter `buildMacOsSeatbeltProfile` port.
pub fn seatbelt_profile(scratch: &str, extension_root: Option<&Path>, network: bool) -> String {
    let mut buf = String::new();
    buf.push_str("(version 1)\n");
    buf.push_str("(deny default)\n");
    buf.push_str("(allow process*)\n");
    buf.push_str("(allow sysctl-read)\n");
    buf.push_str("(allow mach-lookup)\n");
    // The manifest's network mode decides (#2376): `none` denies every
    // socket; anything else keeps the network the DB drivers need.
    if network {
        buf.push_str("(allow network*)\n");
    } else {
        buf.push_str("(deny network*)\n");
    }
    buf.push_str("(allow file-read*)\n");
    buf.push_str("(deny file-read* (subpath \"/Users\"))\n");
    let scratch_lit = seatbelt_string(scratch);
    buf.push_str(&format!("(allow file-write* (subpath {scratch_lit}))\n"));
    buf.push_str(&format!("(allow file-read* (subpath {scratch_lit}))\n"));
    if let Some(root) = extension_root {
        let root_lit = seatbelt_string(&root.display().to_string());
        buf.push_str(&format!("(allow file-read* (subpath {root_lit}))\n"));
    }
    buf.trim_end().to_string()
}

/// The exfiltration mask root (#2300 review): Flutter hard-codes `/home`,
/// but this host may keep user state elsewhere (/Users, /root, XDG dirs) —
/// mask the PARENT of `$HOME` instead, falling back to `/home`. The rest
/// of the tree stays read-only; the plugin's own directory is ro-bound
/// separately so a dev-build exe survives the mask.
pub fn exfiltration_mask() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .as_deref()
        .and_then(|home| home.parent())
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("/home"))
        .to_path_buf()
}

/// Resolve the launch argv: `(outer executable, full args)`.
///
/// - **linux:** `bwrap --unshare-all --share-net --die-with-parent
///   --new-session --ro-bind / / --tmpfs /home --bind <scratch> <scratch>
///   --chdir <scratch> [--ro-bind <root> <root>] --setenv … -- <exe> <args>`
/// - **macos:** `sandbox-exec -p <seatbelt> <exe> <args>`
/// - **windows / probe failure:** direct launch (soft isolation).
pub fn build_launch(
    executable: &Path,
    args: &[String],
    spec: &SandboxSpec,
) -> (PathBuf, Vec<String>) {
    let scratch = spec.scratch.display().to_string();
    let mask = exfiltration_mask();
    // The scratch BASE (the host dir holding every session's scratch):
    // tmpfs'd inside the sandbox so sibling sessions are not readable,
    // then THIS session's scratch is bind-mounted at a fixed path.
    let scratch_base = spec
        .scratch
        .parent()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "/tmp/querya_sandbox".into());
    // The sandbox chdirs into the scratch — a RELATIVE exe path would
    // resolve against it and vanish. Absolute (or canonicalized through a
    // symlink) or nothing.
    let exe = executable
        .canonicalize()
        .unwrap_or_else(|_| executable.to_path_buf());
    #[cfg(target_os = "linux")]
    if sandbox_available() {
        let mut argv: Vec<String> = vec![
            // Isolate all namespaces except network (DB drivers need
            // TCP/TLS) — unless the manifest's network mode says `none`
            // (#2376): then the full unshare stands.
            "--unshare-all".into(),
            "--die-with-parent".into(),
            "--new-session".into(),
            // Root fs read-only; a fresh empty tmpfs over the user-state
            // root (HOME's parent — /home on this host) blocks
            // exfiltration of SSH keys, cloud credentials, shell histories.
            // A degenerate mask (`/`) would shadow the whole tree — the
            // read-only root already covers it, so it is skipped.
            "--ro-bind".into(),
            "/".into(),
            "/".into(),
        ];
        if spec.network {
            argv.push("--share-net".into());
        }
        if mask != Path::new("/") {
            argv.extend(["--tmpfs".into(), mask.display().to_string()]);
        }
        // Sibling sessions' scratch stays INVISIBLE: a fresh tmpfs over
        // the scratch BASE, then this session's scratch re-mounted at its
        // own path (the destination already exists under the read-only
        // root — a bind ON it works; mkdir under ro would not, which is
        // why there is no fixed in-sandbox alias here).
        argv.extend([
            "--tmpfs".into(),
            scratch_base,
            "--bind".into(),
            scratch.clone(),
            scratch.clone(),
            "--chdir".into(),
            scratch.clone(),
        ]);
        if let Some(root) = &spec.extension_root {
            let r = root.display().to_string();
            argv.extend(["--ro-bind".into(), r.clone(), r]);
        }
        // The plugin binary itself must survive the mask: /home is
        // tmpfs'd (exfiltration parity) and a dev build's exe lives under
        // it. Bind the FILE, not its whole directory — sibling build
        // artifacts stay hidden behind the mask (review round). The bind
        // lands AFTER the tmpfs on purpose: bwrap mounts in order, so the
        // ro-bind wins. Covered by the extension root already? Nothing.
        if let Some(dir) = exe.parent() {
            let covered = spec
                .extension_root
                .as_ref()
                .is_some_and(|root| dir.starts_with(root));
            if !covered && dir != Path::new("/") {
                let f = exe.display().to_string();
                argv.extend(["--ro-bind".into(), f.clone(), f]);
            }
        }
        argv.extend([
            "--setenv".into(),
            "QUERYA_SANDBOX_MAX_OPEN_FILES".into(),
            DEFAULT_MAX_OPEN_FILES.into(),
            "--setenv".into(),
            "QUERYA_SANDBOX_SCRATCH".into(),
            scratch.clone(),
        ]);
        argv.push("--".into());
        argv.push(exe.display().to_string());
        argv.extend(args.iter().cloned());
        return (PathBuf::from("bwrap"), argv);
    }
    #[cfg(target_os = "macos")]
    {
        let profile = seatbelt_profile(&scratch, spec.extension_root.as_deref(), spec.network);
        let mut argv = vec!["-p".into(), profile];
        argv.push(exe.display().to_string());
        argv.extend(args.iter().cloned());
        return (PathBuf::from("sandbox-exec"), argv);
    }
    // Windows and every fallback: the plugin binary itself.
    (exe, args.to_vec())
}

/// The explicit, sanitized child environment — the parent's secrets are
/// NEVER forwarded (credentials ride the JSON-RPC).
pub fn sanitized_env(spec: &SandboxSpec) -> Vec<(String, String)> {
    vec![
        (
            "QUERYA_SANDBOX_SCRATCH".into(),
            spec.scratch.display().to_string(),
        ),
        ("QUERYA_SANDBOX_PLUGIN_ID".into(), spec.plugin_id.clone()),
    ]
}

/// Per-session scratch directory: `<tmp>/querya_sandbox/<session>_<ts>_<pid>/`
/// — the Flutter `SandboxScratchDirectory` layout. The host removes it on
/// stop (best effort).
pub fn create_scratch(session_id: &str) -> std::io::Result<PathBuf> {
    let sanitized: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros())
        .unwrap_or_default();
    let dir = std::env::temp_dir()
        .join("querya_sandbox")
        .join(format!("{sanitized}_{stamp}_{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #2376: the manifest's network mode decides share-net — `none`
    /// gets the full unshare, anything else shares (the DB-driver need).
    #[test]
    fn the_network_mode_decides_share_net() {
        let mut with = spec();
        with.network = true;
        let (_, argv_with) = build_launch(Path::new("/bin/true"), &[], &with);
        assert!(argv_with.contains(&"--share-net".to_owned()));
        let mut without = spec();
        without.network = false;
        let (_, argv_without) = build_launch(Path::new("/bin/true"), &[], &without);
        assert!(!argv_without.contains(&"--share-net".to_owned()));
    }

    #[test]
    fn seatbelt_denies_network_when_the_manifest_says_none() {
        let profile = seatbelt_profile("/tmp/q", None, true);
        assert!(profile.contains("(allow network*)"));
        let profile = seatbelt_profile("/tmp/q", None, false);
        assert!(profile.contains("(deny network*)"));
        assert!(!profile.contains("(allow network*)"));
    }

    fn spec() -> SandboxSpec {
        SandboxSpec {
            network: true,
            scratch: PathBuf::from("/tmp/querya_sandbox/test_1"),
            extension_root: Some(PathBuf::from("/opt/ext-root")),
            plugin_id: "querya.test".into(),
        }
    }

    #[test]
    fn linux_argv_is_the_flutter_shape() {
        // The argv shape is platform-gated at runtime; assert the shared
        // pieces on every platform.
        let (exe, argv) = build_launch(
            Path::new("/opt/ext-root/bin/querya-ext-test"),
            &["--flag".into(), "value".into()],
            &spec(),
        );
        let joined = argv.join(" ");
        if cfg!(target_os = "linux") && sandbox_available() {
            assert_eq!(exe, PathBuf::from("bwrap"));
            for flag in [
                "--unshare-all",
                "--share-net",
                "--die-with-parent",
                "--new-session",
                "--ro-bind",
                "--tmpfs",
                "--chdir",
                "--setenv",
            ] {
                assert!(joined.contains(flag), "missing {flag}: {joined}");
            }
            assert!(
                joined.contains(&format!("--tmpfs {}", exfiltration_mask().display())),
                "{joined}"
            );
            // The extension root is ro-bound, the scratch is bind-mounted.
            assert!(joined.contains("--ro-bind /opt/ext-root /opt/ext-root"));
            // The plugin argv comes after the `--` separator, verbatim.
            let sep = argv.iter().position(|a| a == "--").expect("--");
            // The path is canonicalized (the sandbox chdirs into scratch).
            assert!(
                argv[sep + 1].ends_with("querya-ext-test"),
                "{}",
                argv[sep + 1]
            );
            assert_eq!(&argv[sep + 2..], &["--flag".to_string(), "value".into()]);
        } else {
            // Direct launch: the plugin binary itself (canonicalized),
            // args verbatim.
            assert!(exe.ends_with("querya-ext-test"), "{}", exe.display());
            assert_eq!(argv, vec!["--flag".to_string(), "value".into()]);
        }
    }

    #[test]
    fn seatbelt_profile_denies_home_allows_scratch() {
        let profile = seatbelt_profile("/tmp/q s", Some(Path::new("/opt/ext")), true);
        assert!(profile.starts_with("(version 1)"));
        assert!(profile.contains("(deny default)"));
        assert!(profile.contains("(deny file-read* (subpath \"/Users\"))"));
        // The space in the scratch path survives the SBPL literal.
        assert!(profile.contains("(allow file-write* (subpath \"/tmp/q s\"))"));
        assert!(profile.contains("(allow file-read* (subpath \"/opt/ext\"))"));
    }

    #[test]
    fn seatbelt_string_escapes_quotes_and_backslashes() {
        assert_eq!(seatbelt_string("a\"b"), "\"a\\\"b\"");
        assert_eq!(seatbelt_string("a\\b"), "\"a\\\\b\"");
    }

    #[test]
    fn sanitized_env_carries_only_the_explicit_map() {
        let env = sanitized_env(&spec());
        assert!(env.contains(&(
            "QUERYA_SANDBOX_SCRATCH".into(),
            "/tmp/querya_sandbox/test_1".into()
        )));
        assert!(env.contains(&("QUERYA_SANDBOX_PLUGIN_ID".into(), "querya.test".into())));
        assert_eq!(env.len(), 2, "no parent secrets ride along");
    }

    #[test]
    fn scratch_layout_is_sandboxed_and_unique() {
        let a = create_scratch("hello-panel").expect("scratch a");
        let b = create_scratch("hello-panel").expect("scratch b");
        assert!(a.is_dir() && b.is_dir());
        assert_ne!(a, b, "unique per creation");
        assert!(a.starts_with(std::env::temp_dir().join("querya_sandbox")));
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }
}
