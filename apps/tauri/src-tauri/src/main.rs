// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // #2624 (Жучка): Hyprland auto — the session detects itself, nothing
    // is exported by hand. Wayland under Hyprland gets the non-DMA-BUF
    // WebKit workaround BEFORE the webview initialises (the blank-window
    // and hover-flicker families: prism-download-manager#44, godwit#1005).
    // #2690: the scope widens to EVERY Wayland session — the AppImage lag
    // report's matrix (probe/drive-2690.py) put the DMABUF-ON path 60.0 fps
    // p50 17 under motion vs 75.5 p50 13 for DMABUF-OFF, and 18 vs 7 dropped
    // frames on connect, idle equal; OFF is the path Hyprland users ride
    // since #2624, so no session regresses by getting it.
    let wayland = std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v == "wayland");
    if wayland {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    querya_desktop_tauri_lib::run()
}
