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
    // frames on connect, idle equal.
    // #2692: OFF flips back off by default. The DMABUF-off raster path
    // never paints CSS backdrop-filter over the app page — the modal's
    // bokeh (#2656/#2661 scrim blur) only renders on the DMABUF-ON path,
    // measured on WebKitGTK 2.52.6 (a minimal page blurs on both paths;
    // the app page blurs on ON alone). The motion cost above is the price
    // of the frost; QUERYA_DMABUF=0 keeps the #2624/#2690 path as the
    // escape hatch for the blank-window/hover-flicker family.
    let wayland = std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v == "wayland");
    let dmabuf_off = std::env::var("QUERYA_DMABUF").is_ok_and(|v| v == "0");
    if wayland && dmabuf_off {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    querya_desktop_tauri_lib::run()
}
