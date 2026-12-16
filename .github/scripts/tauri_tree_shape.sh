# tauri_tree_shape.sh — sourced by the three apps/tauri tree gates
# (tauri-ci.yml's frontend + rust-windows gates, tauri-headless-smoke.yml's
# smoke gate). ONE classification of the tree shape, because the gates were
# three inline copies and the windows copy had already drifted (the lib.rs
# clause existed there only). The shape test is fail-CLOSED: the mirror
# branch needs BOTH a positive marker (the minimal dogfood package name —
# epic's full crate is querya_desktop_tauri and never matches) AND the
# absence of every full-tree marker (package.json / pnpm-lock.yaml /
# tauri.conf.json / src/lib.rs), so an epic tree that lost its markers to a
# partial sync falls to "other" and the gates' enforcement steps fail it —
# "design" (the #2720 fixtures-only mirror) stays distinguishable from
# "deletion".
#
# Usage:  . "$GITHUB_WORKSPACE/.github/scripts/tauri_tree_shape.sh"
#         case "$(tauri_tree_shape)" in absent|mirror|other) …
# Prints: absent  — no apps/tauri tree (green skip)
#         mirror  — the fixtures-only mirror shape (green skip)
#         other   — anything else; the calling gate decides true/partial
#                   from its OWN markers (they differ per gate).
tauri_tree_shape() {
  if [ ! -d apps/tauri ]; then
    echo absent
  elif [ -f apps/tauri/src-tauri/Cargo.toml ] \
    && grep -q '^name = "querya_ext_hello_panel_pkg"$' apps/tauri/src-tauri/Cargo.toml \
    && [ ! -f apps/tauri/package.json ] \
    && [ ! -f apps/tauri/pnpm-lock.yaml ] \
    && [ ! -f apps/tauri/src-tauri/tauri.conf.json ] \
    && [ ! -f apps/tauri/src-tauri/src/lib.rs ]; then
    echo mirror
  else
    echo other
  fi
}