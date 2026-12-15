//! #2107: the recovery wire contract — the startup error probe and the four
//! recovery actions ride their Rust commands.
import { describe, expect, it, vi } from "vitest";

import {
  profilesBackupDatabase,
  profilesRetryOpen,
  profilesSafeMode,
  profilesStartupError,
  profilesUnlockDatabase,
} from "./recovery";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

describe("recovery api (#2107)", () => {
  it("the startup error probe and the four actions ride the Rust commands", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
    await profilesStartupError();
    expect(invokeMock).toHaveBeenCalledWith("profiles_startup_error");

    invokeMock.mockResolvedValue(undefined);
    await profilesRetryOpen();
    expect(invokeMock).toHaveBeenCalledWith("profiles_retry_open");

    await profilesUnlockDatabase();
    expect(invokeMock).toHaveBeenCalledWith("profiles_unlock_database");

    invokeMock.mockResolvedValue("/tmp/querya.db.corrupted.x.bak");
    await profilesBackupDatabase();
    expect(invokeMock).toHaveBeenCalledWith("profiles_backup_database");

    await profilesSafeMode();
    expect(invokeMock).toHaveBeenCalledWith("profiles_safe_mode");
  });
});