#!/usr/bin/env python3
"""Subset material-symbols-rounded to the Querya ligatures (#2048).

The upstream woff2 ships ~5.4 MB for the full symbol set; the app uses
~54 ligatures routed through `ui/icons/registry.ts` (plus a few literal
names in templates). The ligature components are plain ASCII, so
subsetting by the union of used names keeps every glyph the app needs.

Run from apps/tauri:  python3 scripts/subset-icons.py
Requires: fonttools + brotli  (uv tool run --from 'fonttools[brotli]' …)
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
OUT = ROOT / "public" / "fonts" / "material-symbols-rounded-subset.woff2"
SOURCE_FONT = (
    ROOT / "node_modules" / "material-symbols" / "material-symbols-rounded.woff2"
)


def collect_names() -> set[str]:
    names: set[str] = set()
    # Registry: `key: "ligature_name"` values AND the keys themselves
    # (templates address icons by key).
    registry = (SRC / "ui" / "icons" / "registry.ts").read_text()
    for value in re.findall(r':\s*"([a-z0-9_]+)"', registry):
        names.add(value)
    for key in re.findall(r"^\s*([A-Za-z][A-Za-z0-9]*):\s*\"", registry, re.M):
        names.add(key)
    # Literal names in templates: name="x" and :name="'x'" / 'x' ternaries.
    for vue in SRC.rglob("*.vue"):
        text = vue.read_text()
        names.update(re.findall(r'name="([A-Za-z][A-Za-z0-9]*)"', text))
        names.update(re.findall(r"'([A-Za-z][A-Za-z0-9]*)'", text))
    return names


def main() -> int:
    names = collect_names()
    # Ligature text is what the font must contain; keys are kept too in
    # case a component renders a raw name.
    text = "".join(sorted(names))
    if not SOURCE_FONT.exists():
        print(f"missing {SOURCE_FONT} — run pnpm install", file=sys.stderr)
        return 1
    OUT.parent.mkdir(parents=True, exist_ok=True)
    # gvar/HVAR must go: with the variable tables present, pyftsubset's
    # closure drops the ExtensionSubst-wrapped liga lookup entirely and
    # the icons render as raw letters. Dropping them keeps the default
    # instance (FILL 0 / wght 400 — the only one QueryaIcon asks for).
    cmd = [
        sys.executable,
        "-m",
        "fontTools.subset",
        str(SOURCE_FONT),
        f"--text={text}",
        # NOTE: no --layout-features override — the default set keeps the
        # ligature closure; pinning `liga` alone drops the lookup again.
        "--flavor=woff2",
        f"--output-file={OUT}",
        "--drop-tables+=gvar",
        "--drop-tables+=HVAR",
        "--drop-tables+=DSIG",
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(result.stderr, file=sys.stderr)
        return result.returncode
    size_kb = OUT.stat().st_size / 1024
    print(f"subset ok: {len(names)} names → {OUT} ({size_kb:.0f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())