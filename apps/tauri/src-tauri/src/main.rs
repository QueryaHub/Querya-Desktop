// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // #2624 (Жучка): Hyprland auto — the session detects itself, nothing
    // is exported by hand. Wayland under Hyprland gets the non-DMA-BUF
    // WebKit workaround BEFORE the webview initialises (the blank-window
    // and hover-flicker families: prism-download-manager#44, godwit#1005).
    let wayland = std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v == "wayland");
    let hyprland = std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some();
    // An explicit setting wins — #2639's matrix needs the dmabuf renderer ON
    // on native Wayland to tell the refresh path apart from the renderer.
    if wayland && hyprland
        && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none()
    {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    querya_desktop_tauri_lib::run()
}
