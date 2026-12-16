#!/usr/bin/env bash
# #2628 cold start + #2639 refresh-path matrix — the release tauri binary,
# headful on the 120 Hz display; stderr is the clock (src-tauri/src/perf.rs)
# and the page draws its own frame-time chart under QUERYA_PERF=1.
#
# Env knobs (the #2639 matrix):
#   TAG                            — run label; names the shot + echoed line
#   GDK_BACKEND                    — default x11 (XWayland). Empty/native =
#                                    the webview's native Wayland path.
#   WEBKIT_DISABLE_DMABUF_RENDERER — optional; unset lets main.rs's Hyprland
#                                    workaround set it to 1.
#   SHOTS                          — directory for the frame-time chart shot.
#
# GDK_BACKEND=x11 matters twice over: the native-Wayland window is invisible
# to xdotool (XTEST clicks land on whatever X surface is under the pointer),
# and the WebKitGTK Wayland path pins the webview at 60 Hz while the XWayland
# path vsyncs at the panel's 120 — which is why the clicks (first connect,
# first tree) only run on the x11 backend. Geometry from hyprctl is logical;
# the X coordinate space is logical too, so the clicks use it directly. grim
# crops in physical pixels (×4/3 on this 1.3333-scaled panel).
set -u
BIN="${1:-/home/zhuchka/orca/workspaces/Querya-Desktop/hermit/apps/tauri/src-tauri/target/release/querya_desktop_tauri}"
TAG="${TAG:-xwayland}"
SHOTS="${SHOTS:-}"
SHOT_PREFIX="${SHOT_PREFIX:-perf-2639}"
LOG="$(mktemp /tmp/perf-start-XXXX.log)"
GDK_BACKEND="${GDK_BACKEND-x11}"

# pkill matches comm, which the kernel truncates to 15 chars; and a new GTK
# launch right behind a dying one aborts in gtk::rt::init, so wait the
# teardown out before the next run (the #2639 matrix hits this every cell).
pkill -x querya_desktop_ 2>/dev/null
for _ in $(seq 1 20); do
  ps -eo comm | grep -q '^querya_desktop' || break
  sleep 0.5
done
# An exported-but-empty GDK_BACKEND= inherits into the binary and gtk
# rejects the empty backend name — drop it so "native Wayland" really means
# "no GDK_BACKEND at all".
[ -n "$GDK_BACKEND" ] || unset GDK_BACKEND
env QUERYA_PERF=1 \
  ${GDK_BACKEND:+GDK_BACKEND="$GDK_BACKEND"} \
  ${WEBKIT_DISABLE_DMABUF_RENDERER:+WEBKIT_DISABLE_DMABUF_RENDERER="$WEBKIT_DISABLE_DMABUF_RENDERER"} \
  "$BIN" >"$LOG" 2>&1 &
PID=$!

# Wait for the window, then read its (logical) geometry. The window springs
# open (#2632 motion wave), so the map-time rect can lie — the shot block
# re-reads it once the page has settled.
read_geo() {
  hyprctl clients -j 2>/dev/null | python3 -c "
import json, sys
try:
    cs = json.load(sys.stdin)
except Exception:
    cs = []
for c in cs:
    # The app class, not a querya substring: the user Chromium keeps a
    # Querya-tab open and lists before us.
    # XWayland reports the WM_CLASS capitalised (Querya_desktop_tauri).
    if (c.get('class') or '').lower() == 'querya_desktop_tauri':
        x, y = c['at']
        print(x, y, c['size'][0], c['size'][1])
        break
" 2>/dev/null
}
GEO=""
for _ in $(seq 1 40); do
  sleep 0.5
  GEO=$(read_geo)
  [ -n "$GEO" ] && break
done
if [ -z "$GEO" ]; then
  echo "no window"; kill $PID 2>/dev/null; tail -5 "$LOG"; exit 1
fi
read -r WX WY WW WH <<<"$GEO"
echo "[$TAG] window at $WX,$WY size ${WW}x${WH}"
# The frontend's own 5 s frame recorder (QUERYA_PERF=1) needs the page up.
sleep 4
# SKIP_CLICKS=1 shoots the boot state before the chart overlay (~5 s) and
# without the x11 click sequence — the #2640 pixel-diff pair needs the two
# backends in the same, undecorated frame.
if [ "${GDK_BACKEND:-}" = "x11" ] && [ "${SKIP_CLICKS:-0}" = "0" ]; then
  # Click-to-focus: the webview swallows the first click that focuses it, so
  # a title-bar click lands first and the real clicks below act.
  xdotool mousemove $((WX + 500)) $((WY + 20)) click 1 2>/dev/null
  sleep 0.8
  # First saved row (postgres) — the select/connect click; then its chevron
  # (tree expand = first tree load). Row band ≈ y+154 logical in the sidebar.
  xdotool mousemove $((WX + 150)) $((WY + 154)) click 1 2>/dev/null
  sleep 2.5
  xdotool mousemove $((WX + 19)) $((WY + 154)) click 1 2>/dev/null
  sleep 3
fi
# Let the recorder's chart land in the page before the screenshot —
# unless SKIP_CLICKS wants the pre-chart boot frame for the pixel diff.
[ "${SKIP_CLICKS:-0}" = "1" ] || sleep 2
if [ -n "$SHOTS" ]; then
  mkdir -p "$SHOTS"
  # Re-read: the map-time rect can catch the tiler mid-spring (#2632).
  GEO=$(read_geo)
  [ -n "$GEO" ] && read -r WX WY WW WH <<<"$GEO"
  # A margin around the window: the frame-chart overlay hugs the page's top
  # edge and a zero-margin crop clips its stats line. Geometry stays logical —
  # grim under Hyprland applies the panel scale itself (the manual ×4/3 doubled
  # the crop and dragged neighbouring windows into frame).
  grim -g "$((WX - 8)),$((WY - 8)) $((WW + 16))x$((WH + 16))" \
    "$SHOTS/${SHOT_PREFIX}-${TAG}.png" 2>/dev/null \
    || grim "$SHOTS/${SHOT_PREFIX}-${TAG}.png" 2>/dev/null
fi
kill $PID 2>/dev/null
wait $PID 2>/dev/null
grep '^\[perf\]' "$LOG" | sed "s/^/[$TAG] /" | tee -a /tmp/perf-2639-marks.txt
echo "[$TAG] log: $LOG"