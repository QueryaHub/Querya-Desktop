//! #2895: the `app_info` surface — ONE fetch, cached for the session,
//! ONE fallback shape. Before this the fetch-and-fallback form was
//! duplicated in four places (App boot, onCheckUpdates, AboutDialog,
//! PreferencesDialog), each with its own catch; now the dialogs read the
//! boot cache instead of re-invoking, and the failed-fetch fallback lives
//! here alone (#2136 honest-version: never fabricate a version).
import { invoke } from "@tauri-apps/api/core";

/** The `app_info` command result (lib.rs `app_info`). */
export interface AppInfo {
  name: string;
  stack: string;
  version: string;
  os?: string;
}

/** The single fallback version (#2895 decide-once): a failed app_info
 * shows "unknown" — never a fabricated number (#2136). The update-check
 * label and both dialogs share this one shape. */
export const UNKNOWN_VERSION = "unknown";

let cached: AppInfo | null = null;
let inflight: Promise<AppInfo> | null = null;

/** One `app_info` fetch, cached for the session (#2895): App.vue's boot
 * primes the cache; the dialogs read it on open instead of re-invoking.
 * Concurrent callers share the in-flight promise; a FAILED fetch is not
 * cached, so a retry after a recovery re-invokes. */
export function loadAppInfo(): Promise<AppInfo> {
  if (cached) return Promise.resolve(cached);
  inflight ??= invoke<AppInfo>("app_info")
    .then((info) => {
      cached = info;
      return info;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** The version for labels/checks (#2895): the fetched app version, else
 * the shared UNKNOWN_VERSION — the fallback's only home. */
export async function currentVersion(): Promise<string> {
  try {
    return (await loadAppInfo()).version;
  } catch {
    return UNKNOWN_VERSION;
  }
}

/** Test seam (#2895): the boot cache is module state — tests reset it
 * between cases so a primed cache cannot mask a failed fetch. */
export function resetAppInfoCache(): void {
  cached = null;
  inflight = null;
}