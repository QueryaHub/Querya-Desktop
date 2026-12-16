import { invoke } from "@tauri-apps/api/core";
// #2587 (non-session, вне класса): update_check is an app-level manifest
// invoke — no connections-store row, no ssh tunnel to un-mark, so plain
// formatConnectionError stays here.
import { formatConnectionError } from "./connection";

/** Typed update-check failures from the Rust `UpdateError` (#2126). */
export type UpdateError =
  | { kind: "manifest"; message: string }
  | { kind: "check"; message: string };

/** Preferences update channel (see `PrefsState.updateChannel`). */
export type UpdateChannel = "stable" | "dev";

/** Update metadata returned by the `update_check` command. */
export type UpdateInfo = {
  version: string;
  currentVersion: string;
  body?: string;
  date?: string;
};

/** UI-facing outcome of an update check. */
export type UpdateCheck =
  | { kind: "up-to-date"; currentVersion: string }
  | { kind: "available"; currentVersion: string; version: string; notes?: string }
  | { kind: "unavailable"; detail: string };

/**
 * Pure mapping from the `update_check` command result to UI state.
 *
 * `null` from the command means "no newer version announced"; the endpoint
 * itself failing is handled by {@link checkForUpdates}, not here.
 */
export function describeUpdate(
  update: UpdateInfo | null,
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
 * Checks the update manifest for the given channel.
 *
 * The stub endpoint 404s until the first Tauri release exists; that failure
 * resolves as `unavailable` instead of crashing the caller.
 *
 * @param fallbackVersion shown as "up to date (X)" when the command result
 *   carries no `currentVersion`.
 */
export async function checkForUpdates(
  channel: UpdateChannel = "stable",
  fallbackVersion = "",
): Promise<UpdateCheck> {
  try {
    const update = await invoke<UpdateInfo | null>("update_check", { channel });
    return describeUpdate(update, update?.currentVersion || fallbackVersion);
  } catch (error) {
    return { kind: "unavailable", detail: formatConnectionError(error) };
  }
}