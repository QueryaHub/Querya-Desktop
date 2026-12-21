#!/usr/bin/env bash
# Bumps the Tauri version triplet in sync — src-tauri/Cargo.toml, package.json
# and tauri.conf.json — and verifies they agree (#2501; the dual-ship doc warns
# they are bumped by hand today). A pre-release triplet (X.Y.Z-beta.N) also pins
# the numeric MSI form in tauri.windows.conf.json (bundle.windows.wix.version):
# the wix validator refuses a non-numeric pre-release ("msi refused beta.3" —
# 11e4bf26), so beta.N would otherwise fail the msi target. Like prepare_beta.sh:
# commits and tags nothing, prints the next commands instead.
#
#   scripts/release/prepare_tauri.sh 0.5.0     # bump all three to 0.5.0
#   scripts/release/prepare_tauri.sh --check    # verify only that they match
#
# QUERYA_RELEASE_ROOT points at another checkout (tests).
set -euo pipefail

usage() { echo "usage: $0 <X.Y.Z> | --check" >&2; exit 2; }
[[ $# -eq 1 ]] || usage

ROOT="${QUERYA_RELEASE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
CARGO="$ROOT/apps/tauri/src-tauri/Cargo.toml"
PKG="$ROOT/apps/tauri/package.json"
CONF="$ROOT/apps/tauri/src-tauri/tauri.conf.json"
WIXCONF="$ROOT/apps/tauri/src-tauri/tauri.windows.conf.json"
for f in "$CARGO" "$PKG" "$CONF" "$WIXCONF"; do
  [[ -f "$f" ]] || { echo "error: not found: $f" >&2; exit 1; }
done

problems=0
fail() { echo "✗ $*"; problems=$((problems + 1)); }
ok() { echo "✓ $*"; }

# The numeric ProductVersion the msi target needs for version $1 — empty for a
# stable triplet (the bundler derives X.Y.Z themselves, no pin wanted).
expected_wix_version() {
  local v="$1" base pre build
  [[ "$v" == *-* ]] || { printf '\n'; return; }
  base="${v%%-*}"; pre="${v#*-}"; build="${pre##*.}"
  [[ "$build" =~ ^[0-9]+$ ]] || build=0
  printf '%s\n' "$base.$build"
}

read_versions() {
  V_CARGO="$(sed -n '0,/^version = "/{s/^version = "\([^"]*\)".*/\1/p;}' "$CARGO" | head -1)"
  V_PKG="$(jq -r '.version' "$PKG")"
  V_CONF="$(jq -r '.version' "$CONF")"
}

check() {
  local rc=0 v_wix want
  read_versions
  if [[ "$V_CARGO" == "$V_PKG" && "$V_PKG" == "$V_CONF" ]]; then
    ok "Cargo.toml / package.json / tauri.conf.json all say $V_CARGO"
  else
    fail "version mismatch: Cargo.toml=$V_CARGO package.json=$V_PKG tauri.conf.json=$V_CONF"
    rc=1
  fi
  v_wix="$(jq -r '.bundle.windows.wix.version // empty' "$WIXCONF")"
  want="$(expected_wix_version "$V_CARGO")"
  if [[ "$v_wix" != "$want" ]]; then
    fail "wix.version='$v_wix' but msi needs '$want' for $V_CARGO — the wix validator takes a numeric pre-release only; run the bump"
    rc=1
  fi
  return "$rc"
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
fi

# wix.version pin — unconditional and idempotent: a pre-release triplet gets
# the numeric MSI form, a stable one drops the pin (the bundler derives X.Y.Z).
WIX_WANT="$(expected_wix_version "$VERSION")"
if [[ -n "$WIX_WANT" ]]; then
  jq --arg v "$WIX_WANT" '.bundle.windows.wix.version = $v' "$WIXCONF" > "$WIXCONF.tmp" && mv "$WIXCONF.tmp" "$WIXCONF"
  echo "pinned bundle.windows.wix.version = $WIX_WANT (msi numeric form)"
else
  jq 'del(.bundle.windows.wix.version)' "$WIXCONF" > "$WIXCONF.tmp" && mv "$WIXCONF.tmp" "$WIXCONF"
  echo "dropped the wix.version pin (stable triplet — the bundler derives X.Y.Z)"
fi
check

cat <<MSG

Next, on the release branch:
  cd apps/tauri/src-tauri && cargo metadata --format-version 1 >/dev/null  # Cargo.lock carries the version; the CI gates run --locked
  cd - > /dev/null
  git commit -am "release(tauri): $VERSION"
  git tag -a $TAG -m "Querya (Tauri) $VERSION"
  git push origin HEAD $TAG
The tag triggers .github/workflows/tauri-release.yml (bundles + minisign +
manifests querya-tauri-latest.json / -dev.json on the GitHub Release) and the
package jobs in tauri-ci.yml (bundle proof on the release tag).
MSG

if (( problems )); then exit 1; fi