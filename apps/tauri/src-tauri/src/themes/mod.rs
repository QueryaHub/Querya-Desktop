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

pub mod import;
pub mod jsonc;
pub mod registry;
pub mod remote;

pub use registry::{ThemeEntry, ThemeScan, ThemeSkip};
