import { check } from "@tauri-apps/plugin-updater";

/** UI-facing outcome of an update check. */
export type UpdateCheck =
  | { kind: "up-to-date"; currentVersion: string }
  | { kind: "available"; currentVersion: string; version: string; notes?: string }
  | { kind: "unavailable"; detail: string };

/**
 * Pure mapping from the plugin `check()` result to UI state.
 *
 * `null` from the plugin means "no newer version announced"; the endpoint
 * itself failing is handled by {@link checkForUpdates}, not here.
 */
export function describeUpdate(
  update: { currentVersion: string; version: string; body?: string } | null,
  currentVersion: string,
): UpdateCheck {
  if (!update) {
    return { kind: "up-to-date", currentVersion };
  }
  return {
    kind: "available",
    currentVersion: update.currentVersion || currentVersion,
    version: update.version,
    notes: update.body,
  };
}

/**
 * Checks the configured update endpoints.
 *
 * The stub endpoint 404s until the first Tauri release exists; that failure
 * resolves as `unavailable` instead of crashing the caller.
 *
 * @param fallbackVersion shown as "up to date (X)" when the plugin returns
 *   `null` without its own `currentVersion`.
 */
export async function checkForUpdates(fallbackVersion = ""): Promise<UpdateCheck> {
  try {
    const update = await check();
    return describeUpdate(update, update?.currentVersion || fallbackVersion);
  } catch (error) {
    return {
      kind: "unavailable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}