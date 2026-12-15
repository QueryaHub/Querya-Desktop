import { invoke } from "@tauri-apps/api/core";

/**
 * #2107 startup recovery — the Flutter `QueryaStartupRecoveryApp` parity:
 * the saved store-open error plus the four recovery actions (retry /
 * unlock / backup / safe mode), all riding the ProfileStore commands.
 */

/** The startup open error behind the recovery screen — `null` when
 * querya.db opened normally. */
export function profilesStartupError(): Promise<string | null> {
  return invoke<string | null>("profiles_startup_error");
}

/** Retry opening the database at its current path. */
export function profilesRetryOpen(): Promise<void> {
  return invoke<void>("profiles_retry_open");
}

/** Remove stale WAL/SHM/lock sidecars, then retry the open. */
export function profilesUnlockDatabase(): Promise<void> {
  return invoke<void>("profiles_unlock_database");
}

/** Copy querya.db (and any `-wal`) to a timestamped `.bak`; resolves to the
 * backup path. */
export function profilesBackupDatabase(): Promise<string> {
  return invoke<string>("profiles_backup_database");
}

/** Move the store to a fresh temp database and open it (safe mode). */
export function profilesSafeMode(): Promise<void> {
  return invoke<void>("profiles_safe_mode");
}