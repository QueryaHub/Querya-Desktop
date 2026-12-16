#!/usr/bin/env bash
# Bumps the Tauri version triplet in sync — src-tauri/Cargo.toml, package.json
# and tauri.conf.json — and verifies they agree (#2501; the dual-ship doc warns
# they are bumped by hand today). Like prepare_beta.sh: commits and tags nothing,
# prints the next commands instead.
#
#   scripts/release/prepare_tauri.sh 0.5.0     # bump all three to 0.5.0
#   scripts/release/prepare_tauri.sh --check    # verify only that the three match
#
# QUERYA_RELEASE_ROOT points at another checkout (tests).
set -euo pipefail

usage() { echo "usage: $0 <X.Y.Z> | --check" >&2; exit 2; }
[[ $# -eq 1 ]] || usage

ROOT="${QUERYA_RELEASE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
CARGO="$ROOT/apps/tauri/src-tauri/Cargo.toml"
PKG="$ROOT/apps/tauri/package.json"
CONF="$ROOT/apps/tauri/src-tauri/tauri.conf.json"
for f in "$CARGO" "$PKG" "$CONF"; do
  [[ -f "$f" ]] || { echo "error: not found: $f" >&2; exit 1; }
done

problems=0
fail() { echo "✗ $*"; problems=$((problems + 1)); }
ok() { echo "✓ $*"; }

read_versions() {
  V_CARGO="$(sed -n '0,/^version = "/{s/^version = "\([^"]*\)".*/\1/p;}' "$CARGO" | head -1)"
  V_PKG="$(jq -r '.version' "$PKG")"
  V_CONF="$(jq -r '.version' "$CONF")"
}

check() {
  read_versions
  if [[ "$V_CARGO" == "$V_PKG" && "$V_PKG" == "$V_CONF" ]]; then
    ok "Cargo.toml / package.json / tauri.conf.json all say $V_CARGO"
    return 0
  fi
  fail "version mismatch: Cargo.toml=$V_CARGO package.json=$V_PKG tauri.conf.json=$V_CONF"
  return 1
}

if [[ "$1" == "--check" ]]; then
  check
  exit "$problems"
fi

VERSION="$1"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || {
  echo "error: '$VERSION' is not X.Y.Z (or X.Y.Z-<pre-release>)" >&2; exit 2; }

TAG="querya-tauri-v$VERSION"
if git -C "$ROOT" rev-parse -q --verify "refs/tags/$TAG" >/dev/null 2>&1; then
  fail "tag $TAG already exists"
fi
read_versions
if [[ "$V_CARGO" == "$VERSION" && "$V_PKG" == "$VERSION" && "$V_CONF" == "$VERSION" ]]; then
  ok "triplet already at $VERSION — nothing to bump"
else
  sed -i.bak -E '0,/^version = "[^"]*"/s//version = "'"$VERSION"'"/' "$CARGO" && rm -f "$CARGO.bak"
  jq --arg v "$VERSION" '.version = $v' "$PKG" > "$PKG.tmp" && mv "$PKG.tmp" "$PKG"
  jq --arg v "$VERSION" '.version = $v' "$CONF" > "$CONF.tmp" && mv "$CONF.tmp" "$CONF"
  echo "bumped Cargo.toml / package.json / tauri.conf.json to $VERSION"
  check
fi

cat <<MSG

Next, on the release branch:
  git commit -am "release(tauri): $VERSION"
  git tag -a $TAG -m "Querya (Tauri) $VERSION"
  git push origin HEAD $TAG
The tag triggers .github/workflows/tauri-release.yml (bundles + minisign +
manifests querya-tauri-latest.json / -dev.json on the GitHub Release).
MSG

if (( problems )); then exit 1; fi