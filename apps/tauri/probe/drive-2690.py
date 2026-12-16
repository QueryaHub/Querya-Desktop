#!/usr/bin/env python3
"""#2690 — the whole-app WebKitGTK leg of the AppImage lag field report.

#2643 measured the GLASS SURFACES (static: 120 fps p50 8; under continuous
motion: 85–89). Жучка's 0.5.0-3 report is the WHOLE app lagging, so this
driver runs the real App.vue (probe/index.html over the dogfood backend)
under the system webkit2gtk-4.1 — the renderer the release app links —
through the phases her field report names:

  boot-idle      the settled welcome/home surface (the glass-blob screen)
  storm-fail     `?fail=1`: every saved dial dies at once (her five
                 toasts: postgres pool timeout, clickhouse HTTP, redis
                 refused, mongo selection timeout) — the #2655 stack fills
  storm-idle     the same page 2 s later — the toast stack sitting still
  connect-ok     all five dials succeed (the dogfood backend)
  expand-tree    the first connection's tree expands
  scroll         the sidebar list scrolls for 2 s
  showcase-*     the #2643 kit-controls workload (motion on / frost 0)

Method is harness-webkit.py's: rAF deltas over each phase, warmup dropped,
the #2639 frame-clock gate before the first measured phase (60↔120
bistability). `--dmabuf 0|1` flips WEBKIT_DISABLE_DMABUF_RENDERER — the
#2624 Hyprland workaround main.rs sets under Wayland+Hyprland, i.e. the
CPU-compositing path a field report on someone else's box hits by default.

Run: GDK_BACKEND=x11 python3 probe/drive-2690.py [outdir] [--dmabuf 0|1]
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
OUT = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("--") else "/tmp/probe-2690"
DMABUF_PIN = (
    sys.argv[sys.argv.index("--dmabuf") + 1]
    if "--dmabuf" in sys.argv and sys.argv.index("--dmabuf") + 1 < len(sys.argv)
    else None
)
WM_CLASS = "querya_probe_2690"

os.makedirs(f"{OUT}/shots", exist_ok=True)
# #2692: the shipped default is DMABUF-ON; --dmabuf 1 pins the raster
# escape hatch main.rs sets under QUERYA_DMABUF=0.
if DMABUF_PIN == "1":
    os.environ["WEBKIT_DISABLE_DMABUF_RENDERER"] = "1"
else:
    os.environ.pop("WEBKIT_DISABLE_DMABUF_RENDERER", None)

loop = GLib.MainLoop()


def wait(ms: int) -> None:
    GLib.timeout_add(int(ms), loop.quit)
    loop.run()


def js(expr: str):
    """evaluate_javascript → the JSON-parsed result (harness-webkit.py)."""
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
    js(f"({expr}); 1")


def js_poll(poll_expr: str, timeout_ms: int = 30000):
    deadline = time.monotonic() + timeout_ms / 1000
    while time.monotonic() < deadline:
        if js(f"({poll_expr}) === true"):
            return True
        wait(120)
    return False


def shot(name: str) -> None:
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
    }
    results.append(row)
    print(
        f"{label:<26} fps={row['fps']} p50={row['p50']} p95={row['p95']} "
        f"max={row['max']} >12.5={row['over12']} >16.6={row['over16']} "
        f"lt={row['longTasks']}/{row['longTaskMs']}ms frames={row['frames']}"
    )
    return row


def measure(label: str, run) -> None:
    """One phase: warmup dropped, rAF deltas over the phase's own wall."""
    wait(1200)  # warmup — dropped
    idx0 = js("window.__probe.frameCount()")
    js("window.__probe.resetLongTasks()")
    t0 = time.monotonic()
    run()
    idx1 = js("window.__probe.frameCount()")
    record(label, idx0, idx1, t0)
    shot(label.replace(" ", "-"))


def fresh(suffix: str = "") -> None:
    """A new page — the lens decision memoizes on the first webgl2 probe,
    and `?fail=1` is read at module init."""
    wv.load_uri(URL + suffix)
    for _ in range(80):
        wait(250)
        if js("window.__probe != null") is True:
            break
    js_kick("window.__probe.ready().then(() => { window.__boot = true; })")
    if not js_poll("window.__boot === true"):
        raise SystemExit(f"probe: ready() timed out on {suffix}")


# ---------------------------------------------------------------------
# Boot.
# ---------------------------------------------------------------------
win = Gtk.Window()
win.set_default_size(1280, 800)
win.set_wmclass(WM_CLASS, WM_CLASS)
win.set_title("Querya #2690 probe — WebKitGTK")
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
print("probe loaded:", loaded, "| dmabuf off:", DMABUF_PIN == "1")
js_kick("window.__probe.ready().then(() => { window.__boot = true; })")
js_poll("window.__boot === true")

# The #2639 frame-clock gate: the numbers below mean nothing at 60 Hz.
for attempt in range(4):
    idx0 = js("window.__probe.frameCount()")
    wait(3000)
    idx1 = js("window.__probe.frameCount()")
    stats = js(f"JSON.stringify(window.__probe.frameStats({idx0}))")
    stats = json.loads(stats) if isinstance(stats, str) else (stats or {})
    fps = round(stats.get("fps", 0), 1)
    results.append({"label": f"gate try{attempt}", "fps": fps})
    print(f"gate try{attempt} fps={fps}")
    if fps >= 100:
        break
    wait(2000)

# ---------------------------------------------------------------------
# Phases — the field report's own list.
# ---------------------------------------------------------------------
measure("boot-idle", lambda: wait(3000))

fresh("?fail=1")


def storm():
    js_kick(
        "window.__probe.storm().then(() => {"
        " window.__probe.stormDone = true; })"
    )
    js_poll("window.__probe.stormDone === true", 15000)


measure("storm-fail", storm)
shot("storm-toasts")
measure("storm-idle", lambda: wait(2000))

fresh()
measure(
    "connect-ok",
    lambda: (js_kick("window.__probe.connectAll()"), wait(4000)),
)

conn0 = js("window.__probe.conn0()") or "pg1"
measure(
    "expand-tree",
    lambda: (
        js_kick(f"window.__probe.expandTree({json.dumps(conn0)})"),
        wait(4000),
    ),
)
measure(
    "scroll",
    lambda: (js_kick("window.__probe.scrollSidebar(2000)"), wait(2200)),
)

# Real-use motion over the connected workspace: the dialog enter/exit
# morph — the one blur surface the field state actually moves.
fresh()
js_kick("window.__probe.connectAll()")
wait(4000)
measure(
    "dialog-morph",
    lambda: (js_kick('window.__probe.runCommand("new-conn")'), wait(2500)),
)
measure(
    "dialog-close",
    lambda: (js_kick("window.__probe.closeSpike()"), wait(1500)),
)

# #2643 measured the showcase on a fresh boot page; the connected +
# expanded state above changes what the backdrop re-raster has to paint.
fresh()
js("window.__probe.openShowcase()")
js("window.__probe.setFrost(0.35)")
js("window.__probe.workload(true, '.showcase-surface, .showcase-body .row')")
measure("showcase-motion", lambda: wait(5000))
js("window.__probe.setFrost(0)")
measure("showcase-frost0", lambda: wait(5000))
js("window.__probe.workload(false, '.showcase-surface, .showcase-body .row')")

tag = "dmabuf1" if DMABUF_PIN == "1" else "dmabuf0"
with open(f"{OUT}/stats-2690-{tag}.json", "w") as fh:
    json.dump(results, fh, indent=1)
print("wrote", f"{OUT}/stats-2690-{tag}.json")