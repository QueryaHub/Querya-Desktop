//! #2628 perf review — the frontend half of the cold-start clock. The
//! Rust side prints `[perf] <name> +<ms>ms` against process start (see
//! src-tauri/src/perf.rs); these marks ride the same clock so a release
//! run's stderr is the whole startup story: webview boot → mount → first
//! frame → rows → first connect → first tree. No-op outside the webview
//! (the probe browser answers `perf_mark` itself).
import { invoke } from "@tauri-apps/api/core";

export function mark(name: string): void {
  if (typeof window === "undefined") return;
  if (!(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__) return;
  void invoke("perf_mark", { name }).catch(() => undefined);
}