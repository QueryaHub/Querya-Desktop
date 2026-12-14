#!/usr/bin/env bash
# #2051 — shrink the Linux AppImage before upload.
#
# The AppDir ships encoder-only libs (the runtime never encodes video —
# libaom/libSvtAv1Enc/librav1e/libdav1d, ~19 MB on the distros whose
# webkit pulls the glycin image stack), byte-identical soname chains as
# full copies (libgio ×3, librsvg ×3, …, all nlink=1), and typelibs no
# library in the closure ever loads. This script:
#   1. deletes the encoder-only libs,
#   2. deletes the inert GObject-introspection typelibs,
#   3. hard-links the identical duplicates (du-level dedup; the image
#      size barely moves — mksquashfs dedupes identical files itself),
#   4. repacks the AppDir with appimagetool and gates the trimmed image
#      against an UNTRIMMED repack made with the SAME tool, so the gate
#      measures the trim's effect instead of a tool-generation difference,
#   5. ships the ORIGINAL when the third argument (the bundler's image)
#      is smaller than the repack — the artifact must never grow.
#
# Tool: the appimagetool bundled inside linuxdeploy-plugin-appimage —
# the very one tauri-bundler used for the original image (zstd,
# squashfs-tools 4.6.1). Known tension: AppImageKit's standalone
# "continuous" release is a 2023 build (xz, squashfs 4.4); its xz+bcj
# output measured ~1% LARGER than the bundler's zstd on the CI 0.4.0
# AppDir (93.2 → 94.2 MB, run 49346821504) even though the trim only
# ever removes content there — repacking with the 2023 tool compared
# across tool generations and made #2051's gate unpassable. Repacking
# the pristine AppDir with the plugin's tool reproduces the bundler's
# image byte-for-byte, which is what makes the step-4 baseline equal to
# the bundler's output. The standalone tool stays as the fallback for
# dev machines without the plugin cache (its xz+bcj arguments are then
# used, and step 5 can still ship the bundler's image).
#
# Usage: trim-appimage.sh <Querya.AppDir> <out.AppImage> [bundler.AppImage]
set -euo pipefail

APPDIR="${1:?usage: trim-appimage.sh <AppDir> <out.AppImage> [bundler.AppImage]}"
OUT="${2:?usage: trim-appimage.sh <AppDir> <out.AppImage> [bundler.AppImage]}"

# ---- Repack tool: the plugin's bundled appimagetool when present ----
PLUGIN="${TRIM_PLUGIN_APPIMAGE:-}"
if [ -z "$PLUGIN" ]; then
  for d in "${XDG_CACHE_HOME:-$HOME/.cache}/tauri" "$HOME/.cache/tauri"; do
    if [ -f "$d/linuxdeploy-plugin-appimage.AppImage" ]; then
      PLUGIN="$d/linuxdeploy-plugin-appimage.AppImage"
      break
    fi
  done
fi
TOOL_ARGS=()
if [ -n "$PLUGIN" ]; then
  EXTRACT_DIR="$(dirname "$APPDIR")/appimage-plugin-extract"
  rm -rf "$EXTRACT_DIR"
  mkdir -p "$EXTRACT_DIR"
  (cd "$EXTRACT_DIR" && APPIMAGE_EXTRACT_AND_RUN=1 "$PLUGIN" --appimage-extract > /dev/null)
  TOOL="$EXTRACT_DIR/squashfs-root/appimagetool-prefix/AppRun"
else
  TOOL="$(dirname "$APPDIR")/appimagetool-x86_64.AppImage"
  if [ ! -x "$TOOL" ]; then
    curl -fsSL -o "$TOOL" \
      https://github.com/AppImage/AppImageKit/releases/download/continuous/appimagetool-x86_64.AppImage
    chmod +x "$TOOL"
  fi
  # The 2023-generation tool has no zstd; xz + the x86 branch/xjump
  # filter is the smallest combination its bundled mksquashfs accepts.
  TOOL_ARGS=(--comp xz --mksquashfs-opt="-Xbcj" --mksquashfs-opt="x86")
fi

repack() { # <appdir> <dest>
  local dir="$1" dest="$2" rc=0
  # appimagetool writes the artifact and can still exit 2 with its
  # "should be packaged as" note — validate the artifact, not the rc.
  set +e
  APPIMAGE_EXTRACT_AND_RUN=1 ARCH=x86_64 \
    "$TOOL" ${TOOL_ARGS[@]+"${TOOL_ARGS[@]}"} "$dir" "$dest"
  rc=$?
  set -e
  if [ ! -s "$dest" ]; then
    echo "repack failed (rc=$rc, no artifact)" >&2
    exit "${rc:-1}"
  fi
}

# Baseline repack BEFORE trimming — same tool, same settings, untrimmed
# AppDir. The gate below compares against THIS, not against the bundler's
# image: a cross-generation comparison would measure the tool, not the
# trim (with the plugin's tool the baseline equals the bundler's output
# byte-for-byte; with the fallback tool it at least isolates the trim).
repack "$APPDIR" "$OUT.untrimmed"
BASELINE=$(stat -c%s "$OUT.untrimmed")

# 1. Encoder-only libraries — AV1/VP9/AV2 encoders are build-time-ish
#    payload for libs the runtime only decodes with.
DELETED=$(find "$APPDIR/usr" -type f \
  \( -name 'libaom.so*' -o -name 'libSvtAv1Enc.so*' -o -name 'librav1e.so*' \
     -o -name 'libvpx.so*' -o -name 'libdav1d.so*' \) -print -delete | wc -l)

# 2. GObject-introspection typelibs — nothing in the AppDir links
#    libgirepository (the loader library is not even bundled), so the
#    ~7 MB of .typelib files are inert data. Layout differs per distro
#    (usr/lib vs usr/lib/x86_64-linux-gnu), so match by directory name.
GIR_BYTES=0
while IFS= read -r gir_dir; do
  GIR_BYTES=$((GIR_BYTES + $(du -sb "$gir_dir" | cut -f1)))
  rm -rf "$gir_dir"
done < <(find "$APPDIR/usr" -type d -name girepository-1.0)

# 3. Hard-link byte-identical duplicates (soname chains and repeated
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

# 4. Repack the trimmed AppDir and gate against the untrimmed baseline.
repack "$APPDIR" "$OUT"
TRIMMED=$(stat -c%s "$OUT")
rm -f "$OUT.untrimmed"

echo "trim: deleted $DELETED encoder libs + typelibs ($((GIR_BYTES / 1024 / 1024)) MB), hard-linked $LINK_COUNT files ($((LINKED_BYTES / 1024 / 1024)) MB)"
echo "trim: repack baseline $BASELINE → trimmed $TRIMMED bytes ($((TRIMMED / 1024 / 1024)) MiB)"
if [ "$TRIMMED" -gt "$BASELINE" ]; then
  echo "trim did not shrink the repacked AppImage" >&2
  exit 1
fi

# 5. Never grow the artifact: when the bundler's AppImage was handed
#    over and the repack did not come out strictly smaller, ship the
#    original instead. With the plugin's tool the trimmed repack should
#    always win; this fires for the standalone-tool fallback, whose xz
#    repack can land over the bundler's zstd image (run 49346821504:
#    93.2 → 94.2 MB even with zero encoder libs to delete).
if [ -n "${3:-}" ] && [ -f "${3:-}" ] && [ "$3" != "$OUT" ]; then
  ORIG_SIZE=$(stat -c%s "$3")
  if [ "$TRIMMED" -ge "$ORIG_SIZE" ]; then
    cp -f "$3" "$OUT"
    echo "trim: repack $TRIMMED ≥ bundler $ORIG_SIZE bytes — shipped the original instead"
  fi
fi