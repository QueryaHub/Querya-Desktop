//! Theme file IO — the Rust surface behind the PreferencesDialog theme
//! actions (#2387). Flutter culture: the registry scan gate (every drop
//! WITH its reason), the import copy rules (slugs, content-hash dedupe,
//! id-collision suffixes) and the remote installer (HTTPS policy,
//! fail-closed SHA-256).
//!
//! Watcher decision (#2387 done-when): the Refresh-BUTTON fallback, not
//! the notify-crate watcher — the button is already advertised in the
//! dialog, and a filesystem watcher costs two new dependencies (notify +
//! its debouncer), a background thread and an event channel for a
//! directory the user edits a few times a month. If a later slice needs
//! live repaint on external edits, the watcher plugs in here without
//! moving a single command.
//!
//! Revisit decision (#2766, 2026-12-21): the fallback STAYS. The
//! staleness window the watcher would close is already covered — the
//! theme store re-scans on every PreferencesDialog open (#2439,
//! `loadThemes` in the open-watch), so an external edit shows up the
//! next time the dialog opens, and the Refresh button covers the only
//! remaining window (dialog open WHILE the file changes). No live-repaint
//! complaint has been filed, so the two dependencies, the background
//! thread and the event channel stay unbilled. Flutter parity
//! (`theme_folder_watcher.dart`, #160 TP-F1) is a Flutter-side
//! mechanism, not a Tauri requirement: the Flutter watcher exists for an
//! always-visible theme surface; the Tauri catalog is dialog-scoped.
//! The watcher plugs in here unchanged if a real need ever shows up.

pub mod import;
pub mod jsonc;
pub mod registry;
pub mod remote;

pub use registry::{ThemeEntry, ThemeScan, ThemeSkip};