#!/usr/bin/env bash
# Generates the Tauri updater manifests for a release: querya-tauri-latest.json
# (stable) and querya-tauri-latest-dev.json (dev channel — same content until a
# dev tag stream exists; the updater reads both, see apps/tauri/src-tauri/src/updates.rs).
#
# Manifest = {version, platforms: {<target>: {url, signature}}} — the shape
# tauri-plugin-updater parses (RemoteRelease: `version` + a `platforms` map keyed
# by the updater target string `{os}-{arch}`, e.g. darwin-aarch64). url is the
# release asset URL of the signed artifact and signature is the .sig file content
# (minisign, one base64 line). Classification is name-based; querya-tauri-v0.5.0-3
# confirmed the real Tauri 2.13.1 output against it: the bundler signs the bundles
# directly — .AppImage + .deb, *-setup.exe + *.msi — and names the macOS updater
# archive Querya.app.tar.gz without an arch, which the macOS job stamps with
# `uname -m` before upload so the arch check below has something to read. The
# wrapper patterns (*.AppImage.tar.gz, *.nsis.zip) stay for bundlers that wrap
# the installer again.
#
#   scripts/release/gen_tauri_manifest.sh <assets-dir> <tag> [out-dir]
#
#   <assets-dir> — directory with the built bundles and their .sig files
#   <tag>         — release tag, e.g. querya-tauri-v0.4.0
#   [out-dir]    — where the manifests are written (default: <assets-dir>)
#
# QUERYA_RELEASE_ROOT points at another checkout (tests).
set -euo pipefail

[[ $# -ge 2 ]] || { echo "usage: $0 <assets-dir> <tag> [out-dir]" >&2; exit 2; }
ASSETS="$1"
TAG="$2"
OUT="${3:-$ASSETS}"
[[ -d "$ASSETS" ]] || { echo "error: no such directory: $ASSETS" >&2; exit 1; }

REPO="${GITHUB_REPOSITORY:-QueryaHub/Querya-Desktop}"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"

# platform<TAB>priority<TAB>asset<TAB>sig — priority: lower wins when several
# signed artifacts map to one platform (the updater takes exactly one).
collect() {
  local sig asset plat prio
  while IFS= read -r sig; do
    # Fail closed: an empty .sig means the signing step broke — a partial
    # manifest would ship silently (the stamp step already fails on a missing one).
    [[ -s "$sig" ]] || { echo "error: empty $sig — signing broke; refusing a partial manifest" >&2; exit 1; }
    asset="$(basename "$sig")"; asset="${asset%.sig}"
    case "$asset" in
      # Linux: the wrapped updater artifact first, then the plain ones.
      *.AppImage.tar.gz) plat=linux-x86_64; prio=0 ;;
      *.AppImage)        plat=linux-x86_64; prio=1 ;;
      *.deb)             plat=linux-x86_64; prio=2 ;;
      # Windows: total order, no silent prio tie — the wrapped artifact (the
      # updater's designed form) first, the directly-signed installer second
      # (2.13.1 signs the bundles directly — today's reality), MSI last.
      *nsis.zip|*-setup.nsis.zip) plat=windows-x86_64; prio=0 ;;
      *-setup.exe)       plat=windows-x86_64; prio=1 ;;
      *.msi)             plat=windows-x86_64; prio=2 ;;
      # macOS: .app.tar.gz is the updater artifact; the arch is in its name
      # (the macOS job stamps `uname -m` — 2.13.1 names it Querya.app.tar.gz).
      # The platform key must spell the arch the way the updater looks it up:
      # `{os}-{arch}` with std::env::consts::ARCH — "x86_64", not "x64".
      *.app.tar.gz)
        case "$asset" in
          *aarch64*|*arm64*) plat=darwin-aarch64 ;;
          *x64*|*x86_64*)     plat=darwin-x86_64 ;;
          *) echo "warn: cannot read the arch from $asset — skipped" >&2; continue ;;
        esac
        prio=0 ;;
      *) echo "warn: $asset.sig is not a known updater artifact — skipped" >&2; continue ;;
    esac
    printf '%s\t%s\t%s\t%s\n' "$plat" "$prio" "$asset" "$sig"
  done < <(find "$ASSETS" -name '*.sig' -type f | sort)
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
collect | sort -t$'\t' -k1,1 -k2,2n | awk -F'\t' '!seen[$1]++' > "$tmp/picked.tsv"

if [[ ! -s "$tmp/picked.tsv" ]]; then
  echo "error: no *.sig files under $ASSETS — was the build signed? (TAURI_SIGNING_PRIVATE_KEY)" >&2
  exit 1
fi
for plat in linux-x86_64 windows-x86_64; do
  grep -q "^${plat}	" "$tmp/picked.tsv" || echo "warn: no signed ${plat} artifact in $ASSETS" >&2
done
# A manifest without ANY darwin entry is the silent-regression shape (the arch
# stamp or the signature went missing) — warn on the platform family, not one arch.
grep -q '^darwin-' "$tmp/picked.tsv" || echo "warn: no signed darwin artifact in $ASSETS" >&2

entries="$tmp/entries.jsonl"
: > "$entries"
while IFS=$'\t' read -r plat _prio asset sig; do
  signature="$(tr -d '\n\r' < "$sig")"
  jq -n --arg plat "$plat" --arg url "${BASE_URL}/${asset}" --arg signature "$signature" \
    '{($plat): {url: $url, signature: $signature}}' >> "$entries"
done < "$tmp/picked.tsv"

mkdir -p "$OUT"
# version = the BUILT semver: the Cargo.toml triplet the bundles were made
# from. For a normally-cut release it equals the tag's own version (the pre
# suffix stays: 0.5.0-beta.4 for a 0.5.0-beta.4 triplet — the updater compares
# it against the app version). A re-pointed pre-release tag (#2838: the
# 0.5.0-beta.4 tag force-moved onto the 0.5.0 commit) names a version OLDER
# than what the tree builds — the manifest must name the version this
# release's bundles actually carry, not the tag's stale suffix.
# Fail closed on a stale tag: a tag that disagrees on the BASE version (the
# re-tag cadence of 0.5.0-3 hit exactly this) would name the manifest after a
# version that was never built.
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# QUERYA_RELEASE_ROOT points at another checkout (tests) — the same root
# prepare_tauri.sh checks below, so the triplet read and the check agree.
ROOT="${QUERYA_RELEASE_ROOT:-$SCRIPT_ROOT}"
# The whole triplet + the msi wix pin must agree — the manifest is named after
# them; a disagreement would ship a manifest for a version never built.
# version-hint only warns; here the check gates (security review: one check
# enforces the whole triplet, not just Cargo.toml).
"$SCRIPT_ROOT/scripts/release/prepare_tauri.sh" --check || {
  echo "error: prepare_tauri.sh --check failed — see the ✗ lines above" >&2
  exit 1
}
CARGO_V="$(sed -n '0,/^version = "/{s/^version = "\([^"]*\)".*/\1/p;}' "$ROOT/apps/tauri/src-tauri/Cargo.toml" | head -1)"
TAG_VERSION="${TAG#querya-tauri-v}"
TAG_BASE="${TAG_VERSION%%-*}"
if [[ "$TAG_VERSION" != "$CARGO_V" && "$TAG_BASE" != "$CARGO_V" ]]; then
  echo "error: tag version $TAG_VERSION != Cargo.toml version $CARGO_V — re-tag or fix the triplet" >&2
  exit 1
fi
jq -s --arg v "$CARGO_V" \
  '{version: $v, platforms: (add // {})}' "$entries" > "$OUT/querya-tauri-latest.json"
cp "$OUT/querya-tauri-latest.json" "$OUT/querya-tauri-latest-dev.json"
echo "wrote $OUT/querya-tauri-latest.json and $OUT/querya-tauri-latest-dev.json:"
jq -r '.platforms | to_entries[] | "  \(.key)  \(.value.url)"' "$OUT/querya-tauri-latest.json"