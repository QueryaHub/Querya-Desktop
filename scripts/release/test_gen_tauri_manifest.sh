#!/usr/bin/env bash
# Self-test for gen_tauri_manifest.sh's tag-vs-triplet gate (#2838 step 4).
# The gate fails closed only on a genuinely stale tag: a pre-release tag over
# the stable triplet passes (releases-from-main re-tag), the manifests are
# named after the BUILT triplet, and an exact tag==triplet keeps passing (the
# old cadence). Fixture roots stand in for checkouts — QUERYA_RELEASE_ROOT is
# what gen_tauri_manifest.sh / prepare_tauri.sh read the triplet from.
#
#   ./scripts/release/test_gen_tauri_manifest.sh
set -euo pipefail

GEN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/gen_tauri_manifest.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0

# A minimal fixture checkout: the four files prepare_tauri.sh --check reads.
make_root() { # <triplet> <dir>
  local v="$1" d="$2" pin
  mkdir -p "$d/apps/tauri/src-tauri"
  printf '[package]\nname = "querya"\nversion = "%s"\n' "$v" > "$d/apps/tauri/src-tauri/Cargo.toml"
  printf '{"version":"%s"}\n' "$v" > "$d/apps/tauri/package.json"
  printf '{"version":"%s"}\n' "$v" > "$d/apps/tauri/src-tauri/tauri.conf.json"
  if [[ "$v" == *-* ]]; then
    # The msi wix pin prepare_tauri.sh expects for a pre-release triplet:
    # <base>.<build> (tauri-bundler refuses a non-numeric pre-release).
    pin="${v%%-*}.${v##*.}"
    printf '{"bundle":{"windows":{"wix":{"version":"%s"}}}}\n' "$pin" \
      > "$d/apps/tauri/src-tauri/tauri.windows.conf.json"
  else
    printf '{}\n' > "$d/apps/tauri/src-tauri/tauri.windows.conf.json"
  fi
}

# The real 0.5.0-3/beta.4 asset shape: five signed updater artifacts, the dmg
# unsigned (no .sig — collect() only sees signed files).
ASSETS="$TMP/assets"
mkdir -p "$ASSETS"
for name in Querya_0.5.0_amd64.AppImage Querya_0.5.0_amd64.deb \
            Querya_0.5.0_x64-setup.exe Querya_0.5.0_x64_en-US.msi \
            Querya_arm64.app.tar.gz; do
  echo fake-signature > "$ASSETS/$name.sig"
done

run_gen() { # <triplet> <tag> <out-dir> → prints the exit code
  local v="$1" tag="$2" out="$3" root rc
  root="$TMP/root"
  rm -rf "$root"
  make_root "$v" "$root"
  if QUERYA_RELEASE_ROOT="$root" "$GEN" "$ASSETS" "$tag" "$out" > "$TMP/log" 2>&1; then
    rc=0
  else
    rc=$?
  fi
  printf '%s' "$rc"
}

expect() { # <rc> <want-rc> <label>
  if [[ "$1" != "$2" ]]; then
    echo "✗ $3: exit $1, expected $2"
    fails=$((fails + 1))
  else
    echo "✓ $3"
  fi
}

want_version() { # <file> <want> <label>
  local got
  got="$(jq -r '.version' "$1")"
  if [[ "$got" == "$2" ]]; then
    echo "✓   $3 (version $got)"
  else
    echo "✗   $3: manifest version '$got', expected '$2'"
    fails=$((fails + 1))
  fi
}

# The #2838 step 4 acceptance cases.
rc="$(run_gen 0.5.0 querya-tauri-v0.5.0-beta.4 "$TMP/out1")"
expect "$rc" 0 "tag 0.5.0-beta.4 + triplet 0.5.0 passes"
want_version "$TMP/out1/querya-tauri-latest.json" "0.5.0" "manifest named after the built triplet"

rc="$(run_gen 0.5.0 querya-tauri-v0.5.0 "$TMP/out2")"
expect "$rc" 0 "tag 0.5.0 + triplet 0.5.0 passes"
want_version "$TMP/out2/querya-tauri-latest.json" "0.5.0" "manifest named after the built triplet"

rc="$(run_gen 0.5.0 querya-tauri-v0.4.19 "$TMP/out3")"
expect "$rc" 1 "tag 0.4.19 + triplet 0.5.0 fails (stale tag)"

rc="$(run_gen 0.5.0-beta.4 querya-tauri-v0.5.0-beta.4 "$TMP/out4")"
expect "$rc" 0 "old cadence: tag == pre-release triplet passes"
want_version "$TMP/out4/querya-tauri-latest.json" "0.5.0-beta.4" "manifest named after the built triplet"

# The triplet gate covers the WHOLE set (prepare_tauri.sh --check reads
# Cargo.toml, package.json and tauri.conf.json and fails closed on any
# disagreement): one stale file fails even when the tag agrees.
root="$TMP/root-mismatch"
rm -rf "$root"
make_root "0.5.0" "$root"
printf '{"version":"0.4.19"}\n' > "$root/apps/tauri/package.json"
rc=0
QUERYA_RELEASE_ROOT="$root" "$GEN" "$ASSETS" "querya-tauri-v0.5.0" "$TMP/out-mismatch" > "$TMP/log-mismatch" 2>&1 || rc=$?
expect "$rc" 1 "package.json 0.4.19 under a 0.5.0 triplet fails"
grep -q '✗' "$TMP/log-mismatch" || { echo "✗ mismatch log carries no ✗ line"; fails=$((fails + 1)); }

# The msi wix pin is part of the same check: for a pre-release triplet the
# pin must be <base>.<build> (0.5.0.4 for beta.4) — a stale pin fails closed.
root="$TMP/root-wix"
rm -rf "$root"
make_root "0.5.0-beta.4" "$root"
printf '{"bundle":{"windows":{"wix":{"version":"0.5.4"}}}}\n' > "$root/apps/tauri/src-tauri/tauri.windows.conf.json"
rc=0
QUERYA_RELEASE_ROOT="$root" "$GEN" "$ASSETS" "querya-tauri-v0.5.0-beta.4" "$TMP/out-wix" > "$TMP/log-wix" 2>&1 || rc=$?
expect "$rc" 1 "stale wix pin 0.5.4 under a 0.5.0-beta.4 triplet fails"
grep -q '✗' "$TMP/log-wix" || { echo "✗ wix log carries no ✗ line"; fails=$((fails + 1)); }

# RemoteRelease shape (criterion #2838 step 4): {version, platforms:{…}} with
# the three updater keys; URLs point at the tag's own release assets.
keys="$(jq -r '.platforms | keys | join(",")' "$TMP/out1/querya-tauri-latest.json")"
if [[ "$keys" == "darwin-aarch64,linux-x86_64,windows-x86_64" ]]; then
  echo "✓   platforms keys: $keys"
else
  echo "✗   platforms keys: $keys"
  fails=$((fails + 1))
fi
url="$(jq -r '.platforms["linux-x86_64"].url' "$TMP/out1/querya-tauri-latest.json")"
if [[ "$url" == */releases/download/querya-tauri-v0.5.0-beta.4/* ]]; then
  echo "✓   asset URL points at the tag's release"
else
  echo "✗   asset URL: $url"
  fails=$((fails + 1))
fi
if [[ -s "$TMP/out1/querya-tauri-latest-dev.json" ]]; then
  echo "✓   dev manifest written"
else
  echo "✗   dev manifest missing"
  fails=$((fails + 1))
fi

echo
if (( fails )); then
  echo "$fails problem(s)" >&2
  exit 1
fi
echo "gen_tauri_manifest.sh gate self-test: OK"