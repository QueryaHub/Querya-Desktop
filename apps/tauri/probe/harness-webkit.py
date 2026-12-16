#!/usr/bin/env python3
"""#2643 — the WebKitGTK leg of the #2617 gate's tail measurement.

The probe page under the SYSTEM webkit2gtk-4.1 (the renderer the release
app links — libwebkit2gtk-4.1.so.0), the same three glass states and the
same probe surface as probe/drive-2643.mjs (the Chromium/CDP leg):
rAF deltas over 5 s with the warmup dropped. CDP does not exist in
WebKitGTK — and WebKit's PerformanceObserver has no longtask either — so
the rAF deltas are the only cost metric there; grim shoots the window
(XWayland — the 120 Hz path per #2639; GDK_BACKEND=x11 must be set in the
env). The #2639 frame-clock bistability (60↔120) shows up here too: a
gate waits for the 120 Hz clock before every measured phase.

Run: GDK_BACKEND=x11 python3 probe/harness-webkit.py [outdir]
     (vite dev server on :8228)
"""

import json
import os
import subprocess
import sys
import time

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2  # noqa: E402

URL = "http://localhost:8228/probe/index.html"
OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/probe-2643-webkit"
WM_CLASS = "querya_probe_2643"
SHOWCASE_SEL = ".showcase-surface, .showcase-body .row"
STRIP_SEL = ".strip"
# The #2617 states — identical to drive-2643.mjs.
STATES = [
    ("a-lens", True, 0.35),
    ("b-css", False, 0.35),
    ("c-frost0", False, 0.0),
]

os.makedirs(f"{OUT}/shots", exist_ok=True)
# The Hyprland dmabuf workaround the app's main.rs applies (#2639).
os.environ.setdefault("WEBKIT_DISABLE_DMABUF_RENDERER", "1")

loop = GLib.MainLoop()


def wait(ms: int) -> None:
    """Sleep on the main loop — the webview keeps painting/rAF-ing."""
    GLib.timeout_add(int(ms), loop.quit)
    loop.run()


def js(expr: str):
    """evaluate_javascript → the JSON-parsed result (expressions should
    end in JSON.stringify(...); booleans/numbers pass through). The GI
    async shape: the callback hands a Gio.Task, the value comes out of
    evaluate_javascript_finish as a JavaScriptCore.Value."""
    box = {}
    timer = [0]

    def cb(*args):
        box["task"] = args[1]
        if timer[0]:
            GLib.source_remove(timer[0])
        loop.quit()

    wv.evaluate_javascript(expr, -1, None, None, None, cb, None)
    timer[0] = GLib.timeout_add(20000, lambda: loop.quit())
    loop.run()
    task = box.get("task")
    if task is None:
        return None
    v = wv.evaluate_javascript_finish(task)
    if v is None:
        return None
    for method in ("to_json", "to_string"):
        fn = getattr(v, method, None)
        if fn is None:
            continue
        try:
            return json.loads(fn())
        except Exception:
            pass
    return str(v)


def js_kick(expr: str) -> None:
    """Fire-and-forget (async in-page work; poll a flag afterwards)."""
    js(f"({expr}); 1")


def js_poll(poll_expr: str, timeout_ms: int = 20000):
    """Poll an in-page condition; returns True once it holds."""
    deadline = time.monotonic() + timeout_ms / 1000
    while time.monotonic() < deadline:
        if js(f"({poll_expr}) === true"):
            return True
        wait(120)
    return False


def shot(name: str) -> None:
    """grim the window (physical pixels — the ×4/3 panel scale, the
    perf-start.sh crop math)."""
    out = subprocess.run(
        ["hyprctl", "clients", "-j"], capture_output=True, text=True
    ).stdout
    try:
        clients = json.loads(out)
    except Exception:
        clients = []
    geo = None
    for c in clients:
        if (c.get("class") or "").lower() == WM_CLASS:
            geo = (c["at"], c["size"])
            break
    if geo is None:
        print(f"  [shot {name}] no window in hyprctl")
        return
    (x, y), (w, h) = geo
    geom = f"{x * 4 // 3 - 12},{y * 4 // 3 - 12} {w * 4 // 3 + 24}x{h * 4 // 3 + 24}"
    subprocess.run(
        ["grim", "-g", geom, f"{OUT}/shots/{name}.png"],
        capture_output=True,
    )


results = []


def record(label: str, idx0: int, idx1: int, before_ms: float) -> dict:
    stats = js(f"JSON.stringify(window.__probe.frameStats({idx0}))")
    stats = json.loads(stats) if isinstance(stats, str) else (stats or {})
    frames = max(1, stats.get("frames", 1))
    row = {
        "label": label,
        "wallMs": int((time.monotonic() - before_ms) * 1000),
        "frames": stats.get("frames"),
        "fps": round(stats.get("fps", 0), 1),
        "p50": round(stats.get("p50", 0), 2),
        "p95": round(stats.get("p95", 0), 2),
        "max": round(stats.get("max", 0), 2),
        "over12": stats.get("over12"),
        "over16": stats.get("over16"),
        "longTasks": stats.get("longTasks"),
        "longTaskMs": round(stats.get("longTaskMs", 0), 1),
        "cpuMsPerFrame": None,  # CDP-only; the rAF deltas carry the cost
    }
    results.append(row)
    print(
        f"{label:<30} fps={row['fps']} p50={row['p50']} p95={row['p95']} "
        f"max={row['max']} >12.5={row['over12']} >16.6={row['over16']} "
        f"lt={row['longTasks']}/{row['longTaskMs']}ms"
    )
    return row


def gate(what: str) -> None:
    """The #2639 frame-clock bistability (60↔120) shows up in WebKit's rAF
    path too (the chromium driver gates the same way): wait for the
    120 Hz clock before every measured phase, ≤ 4 × (3 s + 2 s) tries."""
    for attempt in range(4):
        idx0 = js("window.__probe.frameCount()")
        wait(3000)
        idx1 = js("window.__probe.frameCount()")
        stats = js(f"JSON.stringify(window.__probe.frameStats({idx0}))")
        stats = json.loads(stats) if isinstance(stats, str) else (stats or {})
        row = {
            "label": f"gate {what} try{attempt}",
            "fps": round(stats.get("fps", 0), 1),
            "p50": round(stats.get("p50", 0), 2),
        }
        results.append(row)
        print(f"{row['label']:<30} fps={row['fps']} p50={row['p50']}")
        if row["fps"] >= 100:
            return
        wait(2000)


def measure(label: str, sel: str, lens: bool, frost: float, remount: bool,
            open_expr: str | None = None, workload: bool = True) -> None:
    # The kit memoizes the lens decision on the FIRST webgl2 probe, and
    # the boot surfaces probe before any hook — the CSS state gets a fresh
    # page whose ?nolens=1 query patches getContext at module init.
    if remount:
        wv.load_uri(URL + ("" if lens else "?nolens=1"))
        for _ in range(80):
            wait(250)
            if js("window.__probe != null") is True:
                break
        js_kick("window.__probe.ready().then(() => { window.__boot2643 = true; })")
        js_poll("window.__boot2643 === true", 30000)
    js(f"window.__probe.setLens({'true' if lens else 'false'})")
    js(f"window.__probe.setFrost({frost})")
    if remount:
        js_kick(open_expr)
        wait(900)
        print(
            "  eyebrow:",
            js(
                "JSON.stringify("
                "document.querySelector('.eyebrow')?.textContent || '')"
            ),
        )
    if workload:
        js(f"window.__probe.workload(true, {json.dumps(sel)})")
    wait(1200)  # warmup — dropped
    idx0 = js("window.__probe.frameCount()")
    js("window.__probe.resetLongTasks()")
    t0 = time.monotonic()
    wait(5000)
    idx1 = js("window.__probe.frameCount()")
    record(label, idx0, idx1, t0)
    shot(f"{label.replace(' ', '-')}")
    js(f"window.__probe.chart({idx0}, {idx1})")
    wait(350)
    shot(f"chart-{label.replace(' ', '-')}")
    js("window.__probe.chartOff()")
    if workload:
        js(f"window.__probe.workload(false, {json.dumps(sel)})")


# ---------------------------------------------------------------------
# Boot.
# ---------------------------------------------------------------------
win = Gtk.Window()
win.set_default_size(1280, 800)
win.set_wmclass(WM_CLASS, WM_CLASS)
win.set_title("Querya #2643 probe — WebKitGTK")
wv = WebKit2.WebView()
settings = wv.get_settings()
settings.set_enable_developer_extras(True)
win.add(wv)
win.show_all()
wv.load_uri(URL)

loaded = False
while not loaded:
    wait(200)
    loaded = js("window.__probe != null") is True
print("probe loaded:", loaded)

js_kick("window.__probe.ready().then(() => { window.__boot2643 = true; })")
js_poll("window.__boot2643 === true", 30000)
print(
    "webgl2:",
    js("!!document.createElement('canvas').getContext('webgl2')"),
)

# Rig sanity — the XWayland path must lock 120 Hz for the numbers.
idx0 = js("window.__probe.frameCount()")
wait(3000)
idx1 = js("window.__probe.frameCount()")
record("rig idle (sanity)", idx0, idx1, time.monotonic() - 3)
shot("01-boot")

# ---------------------------------------------------------------------
# (1) The 13-control glass showcase.
# ---------------------------------------------------------------------
OPEN_SHOWCASE = "window.__probe.openShowcase()"
for key, lens, frost in STATES:
    gate(f"showcase {key}")
    measure(
        f"showcase {key}",
        SHOWCASE_SEL,
        lens,
        frost,
        remount=True,
        open_expr=OPEN_SHOWCASE,
    )
# Attribution row: the same CSS surface AT REST (workload off). If p50
# stays ~11 ms the cost is per-frame compositing of the glass material,
# not motion-driven re-raster; if it drops to 8.3 the 11 ms is the
# oscillation's re-raster and a still page would meet the budget.
gate("showcase css static")
measure(
    "showcase css static",
    SHOWCASE_SEL,
    False,
    0.35,
    remount=False,
    workload=False,
)
js(
    "window.dispatchEvent(new KeyboardEvent('keydown',"
    "{ key: 'Escape', bubbles: true })); 1"
)
wait(400)

# ---------------------------------------------------------------------
# (2) The connection-home strip.
# ---------------------------------------------------------------------
js_kick(
    "window.__probe.stores.connections.select("
    "window.__probe.stores.connections.items[0].id"
    ").then(() => { window.__sel2643 = true; })"
)
js_poll("window.__sel2643 === true")
js("window.__probe.runCommand('home')")
js_poll("!!document.querySelector('.strip')", 8000)
wait(600)
print(
    "strip canvases (lens surfaces):",
    js("document.querySelectorAll('.strip canvas').length"),
)
shot("05-home-strip")
for key, lens, frost in STATES:
    gate(f"strip {key}")
    measure(f"strip {key}", STRIP_SEL, lens, frost, remount=False)

# ---------------------------------------------------------------------
# Wrap-up.
# ---------------------------------------------------------------------
with open(f"{OUT}/results.json", "w") as fh:
    json.dump(
        {
            "engine": "webkitgtk",
            "webkit": "system libwebkit2gtk-4.1 (gi WebKit2 4.1)",
            "taskDuration": (
                "n/a — CDP-only; WebKit's PerformanceObserver has no "
                "longtask either (supportedEntryTypes: event, first-input, "
                "largest-contentful-paint, mark, measure, navigation, "
                "paint, resource), so the rAF deltas are the only metric"
            ),
            "results": results,
        },
        fh,
        indent=1,
    )
print(f"\nwrote {OUT}/results.json + {OUT}/shots/")
win.destroy()
loop.quit()