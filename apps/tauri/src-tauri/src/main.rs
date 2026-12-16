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
    // Symmetric gate: QUERYA_DMABUF=0 opts INTO the raster path, =1 (or
    // on/true) overrides an inherited WEBKIT_DISABLE_DMABUF_RENDERER pin,
    // unset keeps whatever the environment already exports.
    match std::env::var("QUERYA_DMABUF").ok().as_deref() {
        Some("0") | Some("off") | Some("false") => {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        Some("1") | Some("on") | Some("true") => {
            std::env::remove_var("WEBKIT_DISABLE_DMABUF_RENDERER");
        }
        _ => {}
    }
    if wayland {
        eprintln!(
            "[querya] webkit renderer: {}",
            if std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").is_ok() {
                "dmabuf-off (raster escape hatch)"
            } else {
                "dmabuf-on (default; paints the modal bokeh)"
            },
        );
    }
    querya_desktop_tauri_lib::run()
}
