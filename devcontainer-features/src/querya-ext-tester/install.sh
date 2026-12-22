#!/usr/bin/env bash
# Installs querya-ext-tester from a Querya Desktop release and checks the
# archive against the SHA256SUMS.txt published with that release.
set -euo pipefail

REPO="QueryaHub/Querya-Desktop"
MIN_VERSION="0.4.19" # earlier testers ignored the exit code of main()
REQUESTED="${VERSION:-latest}"
DEST="${QUERYA_EXT_TESTER_DEST:-/usr/local/bin/querya-ext-tester}"

fail() { echo "querya-ext-tester feature: $*" >&2; exit 1; }

ensure_tools() {
  local missing=()
  for tool in curl tar sha256sum; do
    command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
  done
  [ ${#missing[@]} -eq 0 ] && return 0
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y && apt-get install -y --no-install-recommends curl ca-certificates tar coreutils
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache curl ca-certificates tar coreutils
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y curl ca-certificates tar coreutils
  else
    fail "missing ${missing[*]} and no known package manager to install them"
  fi
}

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) TARGET="linux-x64" ;;
  *) fail "only Linux x86_64 is released ($(uname -s)-$(uname -m))" ;;
esac

ensure_tools

if [ "$REQUESTED" = "latest" ]; then
  # The redirect avoids the API and its unauthenticated rate limit.
  TAG="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")"
  TAG="${TAG##*/}"
else
  TAG="${REQUESTED#v}"
fi
# The tester asset's version comes from the release pipeline's version file
# (pubspec.yaml / Cargo.toml), not from the tag, and the two tag families
# (bare 0.4.x, querya-tauri-vX.Y.Z) attach testers differently — so resolve
# BOTH the release and the version from the asset the release actually
# publishes.
# Prints the version; rc: 0 found, 1 no tester for TARGET, 2 list unreadable.
find_tester_version() {
  local tag="$1" page
  page="$(curl -fsSL "https://github.com/${REPO}/releases/expanded_assets/${tag}" 2>/dev/null)" || return 2
  # Bash regex, not `curl | grep -q`: grep -q exits on the first match and
  # SIGPIPEs curl, which pipefail then reads as a failure. The optional
  # pre-release group keeps suffixed testers resolvable (0.5.0-beta.2,
  # 0.5.0-3); it cannot swallow "-linux" because the literal tail after the
  # group pins the split — only one assignment satisfies the pattern.
  [[ "$page" =~ querya-ext-tester-v([0-9][0-9.]*(-[0-9A-Za-z.]+)?)\-${TARGET}\.tar\.gz ]] || return 1
  printf '%s\n' "${BASH_REMATCH[1]}"
}

rc=0
VERSION_NUMBER="$(find_tester_version "$TAG")" || rc=$?
if [ "$rc" -eq 2 ] && [ "$REQUESTED" != "latest" ]; then
  # A pinned bare version may name the family whose tag carries the prefix
  # (0.5.0 exists as querya-tauri-v0.5.0, never as a bare 0.5.0 tag) —
  # retry the Tauri-prefixed variant before giving up. The legacy tags
  # resolve directly and never reach this probe.
  ALT_TAG="querya-tauri-v${TAG}"
  ALT_VERSION="$(find_tester_version "$ALT_TAG")" || ALT_VERSION=""
  if [ -n "$ALT_VERSION" ]; then
    rc=0
    VERSION_NUMBER="$ALT_VERSION"
    TAG="$ALT_TAG"
  fi
fi
if [ "$rc" -eq 2 ]; then
  fail "cannot read the asset list of release '${TAG}'"
elif [ "$rc" -eq 1 ]; then
  if [ "$REQUESTED" != "latest" ]; then
    fail "release '${TAG}' publishes no tester for ${TARGET}"
  fi
  # "latest" points at a release without a tester: walk the release list back
  # to the newest release that carries one. Unreadable entries are skipped
  # (the walk is best-effort; the primary tag already failed loudly above).
  found=""
  while read -r tag; do
    v="$(find_tester_version "$tag")" || continue
    TAG="$tag"
    VERSION_NUMBER="$v"
    found=1
    break
  done < <(curl -fsSL "https://github.com/${REPO}/releases.atom" |
    grep -oE 'releases/tag/[^"<]*' | sed 's|releases/tag/||')
  [ -n "$found" ] || fail "no release carries a tester for ${TARGET}"
fi

if [ "$(printf '%s\n%s\n' "$MIN_VERSION" "$VERSION_NUMBER" | sort -V | head -n1)" != "$MIN_VERSION" ]; then
  fail "querya-ext-tester ${VERSION_NUMBER} is older than ${MIN_VERSION}; its exit codes are not reliable"
fi

ASSET="querya-ext-tester-v${VERSION_NUMBER}-${TARGET}.tar.gz"
BASE="https://github.com/${REPO}/releases/download/${TAG}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "Downloading ${ASSET} from release ${TAG}"
curl -fsSL -o "${WORK}/${ASSET}" "${BASE}/${ASSET}" || fail "cannot download ${BASE}/${ASSET}"
curl -fsSL -o "${WORK}/SHA256SUMS.txt" "${BASE}/SHA256SUMS.txt" || fail "cannot download ${BASE}/SHA256SUMS.txt"

EXPECTED="$(grep " ${ASSET}\$" "${WORK}/SHA256SUMS.txt" | cut -d' ' -f1 || true)"
[ -n "$EXPECTED" ] || fail "${ASSET} is not listed in SHA256SUMS.txt of ${TAG}"
ACTUAL="$(sha256sum "${WORK}/${ASSET}" | cut -d' ' -f1)"
[ "$EXPECTED" = "$ACTUAL" ] || fail "checksum mismatch for ${ASSET}"

tar -xzf "${WORK}/${ASSET}" -C "$WORK"
install -m 0755 "${WORK}/querya-ext-tester" "$DEST"

"$DEST" --help | grep -q "Usage: querya-ext-tester" || fail "installed binary does not run"
echo "Installed querya-ext-tester ${VERSION_NUMBER}"
