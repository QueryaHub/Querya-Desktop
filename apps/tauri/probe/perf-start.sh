#!/usr/bin/env bash
# #2628 cold start — the release tauri binary, headful on the 120 Hz
# display; stderr is the clock (src-tauri/src/perf.rs). The two clicks are
# the dogfood first-run: select a saved row (first connect), then open its
# tree (first tree load).
#
# GDK_BACKEND=x11 matters twice over: the native-Wayland window is invisible
# to xdotool (XTEST clicks land on whatever X surface is under the pointer),
# and the WebKitGTK Wayland path pins the webview at 60 Hz while the XWayland
# path vsyncs at the panel's 120. Geometry from hyprctl is logical; the X
# coordinate space is logical too, so the clicks use it directly. grim crops
# in physical pixels (×4/3 on this 1.3333-scaled panel).
set -u
BIN="${1:-/home/zhuchka/orca/workspaces/Querya-Desktop/hermit/apps/tauri/src-tauri/target/release/querya_desktop_tauri}"
SHOTS="${SHOTS:-}"
LOG="$(mktemp /tmp/perf-start-XXXX.log)"

pkill -x querya_desktop_tauri 2>/dev/null; sleep 0.5
QUERYA_PERF=1 GDK_BACKEND=x11 "$BIN" >"$LOG" 2>&1 &
PID=$!

# Wait for the window, then read its (logical) geometry.
GEO=""
for _ in $(seq 1 40); do
  sleep 0.5
  GEO=$(hyprctl clients -j 2>/dev/null | python3 -c "
import json, sys
try:
    cs = json.load(sys.stdin)
except Exception:
    cs = []
for c in cs:
    t = (c.get('title') or '') + ' ' + (c.get('class') or '')
    if 'querya' in t.lower():
        x, y = c['at']
        print(x, y, c['size'][0], c['size'][1])
        break
" 2>/dev/null)
  [ -n "$GEO" ] && break
done
if [ -z "$GEO" ]; then
  echo "no window"; kill $PID 2>/dev/null; tail -5 "$LOG"; exit 1
fi
read -r WX WY WW WH <<<"$GEO"
echo "window at $WX,$WY size ${WW}x${WH}"
# The frontend's own 5 s frame recorder (QUERYA_PERF=1) needs the page up.
sleep 4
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
if [ -n "$SHOTS" ]; then
  mkdir -p "$SHOTS"
  grim -g "$((WX * 4 / 3)),$((WY * 4 / 3)) $((WW * 4 / 3))x$((WH * 4 / 3))" \
    "$SHOTS/11-webkitgtk-dogfood-tree.png" 2>/dev/null \
    || grim "$SHOTS/11-webkitgtk-dogfood-tree.png" 2>/dev/null
fi
kill $PID 2>/dev/null
wait $PID 2>/dev/null
grep '^\[perf\]' "$LOG" | tee /tmp/perf-start-marks.txt
echo "log: $LOG"