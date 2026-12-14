#!/usr/bin/env bash
# L2 headless MCP end to end for the TAURI app: the real release binary
# under Xvfb with QUERYA_HEADLESS_MCP=1 (the env-gated auto-start hook starts
# the MCP host and connects the seeded shared connection), and a client
# talking MCP through the real `querya-mcp` shim. The Tauri twin of
# headless_mcp_check.sh — the same fixture, the same checks (mcp_stdio_check.py
# unmodified except the connection match), the same 0/1/2 contract.
#
#   scripts/dev/tauri_headless_mcp_check.sh --mcp PATH [--binary DIR] [--log FILE] [--wait SECONDS]
#
#   --mcp PATH      the querya-mcp shim — `cargo build --release` in
#                   apps/tauri/src-tauri builds it beside the app binary
#                   (the runtime finds it as a sibling or via QUERYA_MCP_SHIM)
#   --binary DIR    built binaries, as for tauri_headless_app.sh
#                   (--bundle DIR is the same thing; --wait passes through)
#   --log FILE      the app's output, as for tauri_headless_app.sh
#
# Needs what tauri_headless_app.sh needs, plus python3. Exit codes are
# tauri_headless_app.sh's: 0 all checks passed, 1 something failed, 2 usage/tools.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
mcp=""
pass=()
while [ $# -gt 0 ]; do
  case "$1" in
    --mcp) mcp="${2:-}"; shift 2 ;;
    --binary | --bundle | --log | --wait) pass+=("$1" "${2:-}"); shift 2 ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "tauri_headless_mcp_check: unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -x "$mcp" ] || { echo "tauri_headless_mcp_check: --mcp must point at the querya-mcp executable" >&2; exit 2; }
command -v python3 >/dev/null 2>&1 || { echo "tauri_headless_mcp_check: python3 is missing" >&2; exit 2; }
command -v sqlite3 >/dev/null 2>&1 || { echo "tauri_headless_mcp_check: sqlite3 is missing" >&2; exit 2; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/querya-tauri-mcp-check.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# The database the model will query — headless_mcp_check.sh's fixture.
sqlite3 "$tmp/fixture.db" <<'SQL'
CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price REAL NOT NULL);
INSERT INTO items (name, price) VALUES ('alpha', 10), ('beta', 20), ('gamma', 30);
SQL

# The seed in the Tauri profile store's schema (profiles/store.rs: TEXT ids,
# driver/path columns) plus the app_settings keys the headless auto-start hook
# reads — the Flutter McpAccessStore parity. The app_settings table belongs to
# the fixture, not the app's migrations; the hook reads it as unset when it is
# absent. Connection 102 stays unshared, so the check sees that sharing is
# opt-in (its query is refused, it is never listed).
cat >"$tmp/seed.sql" <<SQL
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
INSERT OR REPLACE INTO connections (id, driver, name, path, created_at, updated_at)
  VALUES ('101', 'sqlite', 'mcp-fixture', '$tmp/fixture.db', datetime('now'), datetime('now')),
         ('102', 'sqlite', 'not-shared', '$tmp/fixture.db', datetime('now'), datetime('now'));
INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mcp_server_enabled', 'true');
INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mcp_read_connection_ids', '["101"]');
SQL

status=0
# QUERYA_HEADLESS_MCP is the app's env gate: it auto-starts the MCP host
# (endpoint file written before any client connects) and connects the shared
# connection; tauri_headless_app.sh exports QUERYA_MCP_ENDPOINT for this run,
# which the shim the client spawns reads.
QUERYA_HEADLESS_MCP=1 "$here/tauri_headless_app.sh" ${pass[@]+"${pass[@]}"} \
  --seed-sql "$tmp/seed.sql" \
  --keep 3 \
  --run "python3 '$here/mcp_stdio_check.py' --mcp '$mcp' --connection 101 --unshared-id 102" \
  || status=$?
exit "$status"