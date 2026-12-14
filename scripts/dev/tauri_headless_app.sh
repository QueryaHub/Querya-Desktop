#!/usr/bin/env bash
# L2 headless run for the Tauri app: the real querya_desktop_tauri release
# binary under a virtual display, on a throw-away XDG data directory. This is
# the Tauri twin of scripts/dev/headless_app.sh and proves the layer tauri-ci
# never exercises: the webkit2gtk/GTK runtime of the built app.
#
#   scripts/dev/tauri_headless_app.sh [options]
#
#   --binary DIR        directory with the built binaries (default:
#                       apps/tauri/src-tauri/target/release); must contain
#                       `querya_desktop_tauri` plus the sidecars `querya-mcp`,
#                       `querya-ext-echo`, `querya-ext-hello-panel` (the
#                       runtime resolves them as siblings). `--bundle DIR` is
#                       the same option under headless_app.sh's name.
#   --screenshot FILE   save a screenshot of the virtual screen (PNG)
#   --wait SECONDS      how long to wait for the window (default 60)
#   --keep SECONDS      how long it has to stay alive after the window shows up
#                       (default 3); catches crashes right after start
#   --log FILE          copy the app's stdout / stderr there
#   --keep-data         do not delete the temporary XDG data directory
#   --seed-sql FILE     SQL applied to the profile database (querya.db) before
#                       the app under test starts: the app runs once to create
#                       and migrate the database, is stopped, FILE is applied
#                       with sqlite3, and the app starts again
#   --run COMMAND       shell command to run once the window is up (the app
#                       stays up meanwhile); the exit code is its exit code.
#                       Gets QUERYA_MCP_ENDPOINT (this run's own endpoint file),
#                       QUERYA_HEADLESS_DB and QUERYA_HEADLESS_DATA
#   -h, --help          this text
#
# Exit codes: 0 the app started, showed a window and stayed up (and --run
# succeeded); 1 it died, no window appeared in time, or --run failed; 2 usage
# error, missing binaries or missing tool.
#
# Needs: Xvfb; xdotool or xwininfo to see the window (without them the check is
# "the process is still alive after --wait"); ImageMagick `import` for
# --screenshot. Environment: QUERYA_HEADLESS_DISPLAY to force a display number.
#
# WebKit under a bare Xvfb: the script sets WEBKIT_DISABLE_DMABUF_RENDERER=1
# (the dmabuf renderer misbehaves on Xvfb, tauri#15936). Should the window come
# up blank anyway, WEBKIT_DISABLE_COMPOSITING_MODE=1 and/or
# LIBGL_ALWAYS_SOFTWARE=1 are the documented next fallbacks — export them
# before running the script.
set -u

bin_dir=""
screenshot=""
wait_s=60
keep_s=3
log_out=""
keep_data=0
seed_sql=""
run_cmd=""

usage() { sed -n '2,/^set -u/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
die() { printf 'tauri_headless_app: %s\n' "$*" >&2; exit 2; }
say() { printf 'tauri_headless_app: %s\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --binary | --bundle) bin_dir="${2:-}"; shift 2 ;;
    --screenshot) screenshot="${2:-}"; shift 2 ;;
    --wait) wait_s="${2:-}"; shift 2 ;;
    --keep) keep_s="${2:-}"; shift 2 ;;
    --log) log_out="${2:-}"; shift 2 ;;
    --keep-data) keep_data=1; shift ;;
    --seed-sql) seed_sql="${2:-}"; shift 2 ;;
    --run) run_cmd="${2:-}"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

# The raw release binaries, not a bundle: no AppImage/deb, no fuse2/mount
# handling in a container (tauri-ci's package-linux already proves bundling).
repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
if [ -z "$bin_dir" ]; then
  for candidate in "$repo_root/apps/tauri/src-tauri/target/release" apps/tauri/src-tauri/target/release; do
    if [ -x "$candidate/querya_desktop_tauri" ]; then bin_dir="$candidate"; break; fi
  done
fi
[ -n "$bin_dir" ] || die "no release binaries found; cargo build --release in apps/tauri/src-tauri or pass --binary DIR"
[ -x "$bin_dir/querya_desktop_tauri" ] || die "$bin_dir/querya_desktop_tauri is missing or not executable"
for sidecar in querya-mcp querya-ext-echo querya-ext-hello-panel; do
  [ -x "$bin_dir/$sidecar" ] || die "sidecar $bin_dir/$sidecar is missing or not executable (cargo build --release builds all bins)"
done
command -v Xvfb >/dev/null 2>&1 || die "Xvfb is not installed (apt-get install xvfb)"
if [ -n "$seed_sql" ]; then
  [ -f "$seed_sql" ] || die "--seed-sql: $seed_sql is not a file"
  command -v sqlite3 >/dev/null 2>&1 || die "--seed-sql needs the sqlite3 command (apt-get install sqlite3)"
fi
if [ -n "$screenshot" ] && ! command -v import >/dev/null 2>&1; then
  die "--screenshot needs ImageMagick's 'import' (apt-get install imagemagick)"
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/querya-tauri-headless.XXXXXX")"
app_pid=""
app_group=""
app_win_pid=""
xvfb_pid=""

# The app runs in its OWN process group, and start_app's `sh` announces that
# group's id before exec'ing the runner chain. Two traps make the announced
# pid — never $! — the one to watch and kill: dbus-run-session does not
# forward signals to its child (the extension sidecars are its grandchildren
# too), and setsid FORKS when the background job is already a group leader
# (interactive shells with job control), so $! can die right after starting.
app_alive() {
  [ -n "$app_group" ] && kill -0 -- -"$app_group" 2>/dev/null
}

stop_group() {
  app_alive || return 0
  kill -TERM -- -"$app_group" 2>/dev/null
  for _ in $(seq 1 20); do
    app_alive || break
    sleep 0.5
  done
  kill -KILL -- -"$app_group" 2>/dev/null
}

cleanup() {
  local status=$?
  stop_group
  if [ -n "$xvfb_pid" ]; then
    kill -TERM "$xvfb_pid" 2>/dev/null
    wait "$xvfb_pid" 2>/dev/null
  fi
  if [ -n "$log_out" ] && [ -f "$work/app.log" ]; then
    cp "$work/app.log" "$log_out" 2>/dev/null
  fi
  if [ "$keep_data" -eq 1 ]; then
    say "data and log kept in $work"
  else
    rm -rf "$work"
  fi
  exit "$status"
}
trap cleanup EXIT

fail_with_log() {
  say "$1"
  if [ -f "$work/app.log" ]; then
    say "--- last lines of the app output ---"
    tail -n 40 "$work/app.log" >&2
  fi
  exit 1
}

# A free display number.
if [ -n "${QUERYA_HEADLESS_DISPLAY:-}" ]; then
  num="${QUERYA_HEADLESS_DISPLAY#:}"
else
  num=99
  while [ -e "/tmp/.X${num}-lock" ] || [ -S "/tmp/.X11-unix/X${num}" ]; do
    num=$((num + 1))
    [ "$num" -lt 200 ] || die "no free X display between :99 and :199"
  done
fi
export DISPLAY=":${num}"

Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp >"$work/xvfb.log" 2>&1 &
xvfb_pid=$!
for _ in $(seq 1 40); do
  [ -S "/tmp/.X11-unix/X${num}" ] && break
  kill -0 "$xvfb_pid" 2>/dev/null || { cat "$work/xvfb.log" >&2; die "Xvfb did not start"; }
  sleep 0.25
done
[ -S "/tmp/.X11-unix/X${num}" ] || die "Xvfb on $DISPLAY did not come up"
say "virtual display $DISPLAY"

# Throw-away data: profiles/store.rs opens `dirs::data_dir()/querya_desktop/
# querya.db`, and dirs honors XDG_DATA_HOME — pointing the XDG bases into the
# work dir makes every run start on an empty profile without touching the
# home directory (no portable-mode env needed, #2106 not required).
# XDG_RUNTIME_DIR must exist with mode 0700 to be honored.
mkdir -p "$work/data" "$work/cache" "$work/runtime"
chmod 700 "$work/runtime"
export XDG_DATA_HOME="$work/data"
export XDG_CACHE_HOME="$work/cache"
export XDG_RUNTIME_DIR="$work/runtime"

export NO_AT_BRIDGE=1
# The dmabuf renderer misbehaves on a bare Xvfb (tauri#15936); the
# compositing / software-GL fallbacks stay opt-in (see the header).
export WEBKIT_DISABLE_DMABUF_RENDERER=1

# Own endpoint file, so that a second app on the machine (or a leftover one)
# can never be the one querya-mcp talks to. The app honors QUERYA_MCP_ENDPOINT
# for both the override and its default write location.
export QUERYA_MCP_ENDPOINT="$work/mcp-endpoint.json"

runner=()
if command -v dbus-run-session >/dev/null 2>&1; then
  runner=(dbus-run-session --)
fi

start_app() {
  # setsid: the exec'd chain (sh → dbus-run-session → app → sidecars) becomes
  # a new session and process group. The sh writes its own pid — the group
  # leader's, whether setsid forked or not — to app.pid before exec'ing, so
  # app_group is always the id to signal later.
  rm -f "$work/app.pid"
  setsid sh -c 'echo $$ >"$1"; shift; exec "$@"' sh "$work/app.pid" \
    ${runner[@]+"${runner[@]}"} "$bin_dir/querya_desktop_tauri" \
    >>"$work/app.log" 2>&1 &
  app_pid=$!
  for _ in $(seq 1 40); do
    [ -s "$work/app.pid" ] && break
    sleep 0.1
  done
  app_group="$(cat "$work/app.pid" 2>/dev/null)"
  # The app's own pid (its window carries it as _NET_WM_PID, which the
  # screenshot fallback needs): with the wrapper it is the group leader's
  # child; without one the leader IS the app.
  app_win_pid=""
  if [ "${#runner[@]}" -gt 0 ]; then
    for _ in $(seq 1 40); do
      app_win_pid="$(pgrep -P "$app_group" 2>/dev/null | head -1)"
      [ -n "$app_win_pid" ] && break
      sleep 0.1
    done
  else
    app_win_pid="$app_group"
  fi
  say "started querya_desktop_tauri (pid group $app_group)"
}

stop_app() {
  stop_group
  [ -n "$app_pid" ] || return 0
  wait "$app_pid" 2>/dev/null
  app_pid=""
  app_group=""
  app_win_pid=""
}

have_window_tool=0
if command -v xdotool >/dev/null 2>&1 || command -v xwininfo >/dev/null 2>&1; then
  have_window_tool=1
fi

window_up() {
  if command -v xdotool >/dev/null 2>&1; then
    xdotool search --onlyvisible --name '.' >/dev/null 2>&1
  else
    # A top-level window with a real size (nothing else maps one on a bare Xvfb).
    xwininfo -root -tree 2>/dev/null | grep -Eq '[0-9]{3,4}x[0-9]{3,4}\+'
  fi
}

wait_for_window() {
  local deadline=$((SECONDS + wait_s)) shown=0
  while [ "$SECONDS" -lt "$deadline" ]; do
    app_alive || fail_with_log "the app exited before showing a window"
    if [ "$have_window_tool" -eq 1 ]; then
      if window_up; then shown=1; break; fi
    fi
    sleep 1
  done
  if [ "$have_window_tool" -eq 1 ]; then
    [ "$shown" -eq 1 ] || fail_with_log "no window after ${wait_s}s"
    say "window is up"
  else
    say "no xdotool / xwininfo: only checking that the process stays alive"
  fi
}

start_app
wait_for_window

if [ -n "$seed_sql" ]; then
  # The first start created and migrated the profile database. Let it settle,
  # stop the app (it holds the file open), seed, and start again.
  sleep 2
  stop_app
  db="$(find "$work/data" -name querya.db -print -quit 2>/dev/null)"
  [ -n "$db" ] || fail_with_log "the profile database querya.db was not created under $XDG_DATA_HOME"
  sqlite3 "$db" <"$seed_sql" || fail_with_log "could not apply $seed_sql to $db"
  say "seeded $(basename "$seed_sql") into $db"
  start_app
  wait_for_window
fi

end=$((SECONDS + keep_s))
while [ "$SECONDS" -lt "$end" ]; do
  app_alive || fail_with_log "the app exited after showing its window"
  sleep 0.5
done

if [ -n "$screenshot" ]; then
  mkdir -p "$(dirname "$screenshot")"
  shot_ok=0
  if import -display "$DISPLAY" -window root "$screenshot" 2>"$work/import.log"; then
    say "screenshot: $screenshot"
    shot_ok=1
  else
    # ImageMagick's import captures nothing when the target window is not
    # IsViewable — a real Xvfb root always is, but a compositor's XWayland
    # root may not be. Fall back to THIS run's window (by _NET_WM_PID, so a
    # leftover instance on the display can never win), else any window with
    # the configured title.
    wid=""
    if command -v xdotool >/dev/null 2>&1; then
      if [ -n "$app_win_pid" ]; then
        wid="$(xdotool search --onlyvisible --pid "$app_win_pid" 2>/dev/null | head -1)"
      fi
      [ -n "$wid" ] || wid="$(xdotool search --onlyvisible --name 'Querya' 2>/dev/null | tail -1)"
    fi
    if [ -n "$wid" ] &&
      import -display "$DISPLAY" -window "$wid" "$screenshot" 2>>"$work/import.log"; then
      say "screenshot: $screenshot (app window — the screen root was not viewable)"
      shot_ok=1
    fi
  fi
  if [ "$shot_ok" -eq 0 ]; then
    cat "$work/import.log" >&2
    fail_with_log "could not take the screenshot"
  fi
fi

if [ -n "$run_cmd" ]; then
  export QUERYA_HEADLESS_DB
  QUERYA_HEADLESS_DB="$(find "$work/data" -name querya.db -print -quit 2>/dev/null)"
  export QUERYA_HEADLESS_DATA="$work/data"
  say "running: $run_cmd"
  if ! bash -c "$run_cmd"; then
    fail_with_log "--run command failed"
  fi
  app_alive || fail_with_log "the app died while the command ran"
fi

say "ok"
exit 0