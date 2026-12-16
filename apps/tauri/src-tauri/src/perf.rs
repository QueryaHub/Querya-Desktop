//! #2628 perf review — the cold-start clock. One process-wide `Instant`
//! plus a `perf_mark` command: the release binary's stderr is the only
//! console the webview never reaches, so the frontend reports its own
//! marks (module eval, first frame, first connect) through here and the
//! Rust side marks the window/store beats. `eprintln` per mark — the
//! measurement runs are seconds-long, the marks are not hot-path.
use std::sync::LazyLock;
use std::time::Instant;

static T0: LazyLock<Instant> = LazyLock::new(Instant::now);

/// Print `[perf] <name> +<ms>ms` against process start.
pub fn mark(name: &str) {
    eprintln!("[perf] {name} +{}ms", T0.elapsed().as_millis());
}

/// The frontend half of the clock — one command, every mark named.
#[tauri::command]
pub fn perf_mark(name: String) {
    mark(&name);
}

/// `QUERYA_PERF=1` switches the webview's frame recorder on — the one
/// surface the CDP probes cannot reach (WebKitGTK has no remote debugging
/// channel the way Chromium does), so the page reports its own rAF
/// statistics through `perf_mark`.
#[tauri::command]
pub fn perf_flag() -> bool {
    std::env::var_os("QUERYA_PERF").is_some()
}