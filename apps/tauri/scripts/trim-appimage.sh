#!/usr/bin/env bash
# #2051 — shrink the Linux AppImage before upload.
#
# The AppDir shipped ~17 MB of encoder-only libs (the runtime never encodes
# video) and byte-identical soname chains as full copies (libgio ×3,
# librsvg ×3, …, all nlink=1). This script:
#   1. deletes the encoder-only libs,
#   2. hard-links the identical duplicates,
#   3. repacks the AppDir with appimagetool (the same tool family the
#      bundler uses; downloaded on demand, cached next to the bundle),
#   4. ships the ORIGINAL when the repack did not beat it (third arg) —
#      the trim must never grow the artifact.
#
# Measured on 0.4.0 (epic run 49346821504): the encoder-lib heuristic
# found 0 matches (deps drifted since 0.1.0), hard-linking saved 27 MB
# uncompressed (26 files) but compression absorbed it all — the repack
# landed +1 MB over the bundler's output, so step 4 shipped the original.
#
# Usage: trim-appimage.sh <Querya.AppDir> <out.AppImage> [bundler.AppImage]
set -euo pipefail

APPDIR="${1:?usage: trim-appimage.sh <AppDir> <out.AppImage>}"
OUT="${2:?usage: trim-appimage.sh <AppDir> <out.AppImage>}"

BEFORE=$(du -sb "$APPDIR" | cut -f1)

# 1. Encoder-only libraries — AV1/VP9/AV2 encoders are build-time-ish
#    payload for libs the runtime only decodes with.
DELETED=$(find "$APPDIR/usr" -type f \
  \( -name 'libaom.so*' -o -name 'libSvtAv1Enc.so*' -o -name 'librav1e.so*' \
     -o -name 'libvpx.so*' -o -name 'libdav1d.so*' \) -print -delete | wc -l)

# 2. Hard-link byte-identical duplicates (soname chains and repeated
#    assets). Anything under 4 KB is not worth hashing.
LINKED=$(python3 - "$APPDIR" <<'PY'
import hashlib
import os
import sys

root = sys.argv[1]
by_digest: dict[tuple[int, str], str] = {}
linked = 0
saved = 0
for dirpath, _dirs, files in os.walk(root):
    for name in files:
        path = os.path.join(dirpath, name)
        if os.path.islink(path):
            continue
        try:
            size = os.path.getsize(path)
        except OSError:
            continue
        if size < 4096:
            continue
        digest = hashlib.sha256(open(path, "rb").read()).hexdigest()
        key = (size, digest)
        first = by_digest.get(key)
        if first is None:
            by_digest[key] = path
            continue
        os.remove(path)
        os.link(first, path)
        linked += 1
        saved += size
print(f"{linked} {saved}")
PY
)
LINK_COUNT=$(echo "$LINKED" | awk '{print $1}')
LINKED_BYTES=$(echo "$LINKED" | awk '{print $2}')

AFTER=$(du -sb "$APPDIR" | cut -f1)
echo "trim: deleted $DELETED encoder libs, hard-linked $LINK_COUNT files ($((LINKED_BYTES / 1024 / 1024)) MB), AppDir $((BEFORE / 1024 / 1024)) → $((AFTER / 1024 / 1024)) MB"

# 3. Repack with appimagetool (same tool family as the bundler; cached
#    beside the bundle so CI runs reuse it). xz + the x86 branch/xjump
#    filter is the smallest combination the bundled mksquashfs accepts —
#    measured ~2 MiB under the raw bundler output on the 0.1.0 AppImage
#    (the trim's 35 MB of duplicates/encoders mostly compresses away;
#    the 0.4.0 measurement flipped this — see step 4 below).
TOOL="$(dirname "$APPDIR")/appimagetool-x86_64.AppImage"
if [ ! -x "$TOOL" ]; then
  curl -fsSL -o "$TOOL" \
    https://github.com/AppImage/AppImageKit/releases/download/continuous/appimagetool-x86_64.AppImage
  chmod +x "$TOOL"
fi
# appimagetool writes the artifact and still exits 2 with its
# "should be packaged as" note when invoked this way — the artifact is
# what matters, so validate it instead of the exit code.
set +e
APPIMAGE_EXTRACT_AND_RUN=1 ARCH=x86_64 \
  "$TOOL" --comp xz --mksquashfs-opt="-Xbcj" --mksquashfs-opt="x86" \
  "$APPDIR" "$OUT"
TOOL_RC=$?
set -e
if [ ! -s "$OUT" ]; then
  echo "repack failed (rc=$TOOL_RC, no artifact)" >&2
  exit "${TOOL_RC:-1}"
fi

OUT_SIZE=$(stat -c%s "$OUT")
echo "trim: wrote $OUT ($((OUT_SIZE / 1024 / 1024)) MB)"

# 4. Never grow the artifact: when the bundler's AppImage was handed over
#    and the repack did not come out strictly smaller, ship the original
#    instead. #2051's shrink guard was calibrated on the 0.1.0 dependency
#    set; the +1 MB repack on 0.4.0 turned that assumption into a red
#    Linux job (run 49346821504) even though the step itself was healthy.
if [ -n "${3:-}" ] && [ -f "$3" ]; then
  ORIG_SIZE=$(stat -c%s "$3")
  if [ "$OUT_SIZE" -ge "$ORIG_SIZE" ]; then
    cp -f "$3" "$OUT"
    echo "trim: repack $OUT_SIZE ≥ bundler $ORIG_SIZE bytes — shipped the original instead"
  fi
fi