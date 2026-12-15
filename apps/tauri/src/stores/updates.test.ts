//! #2463: overlapping update checks share one in-flight promise — the
//! dedupe branch must hand back the real result, not `lastCheck === null`.
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkForUpdates, type UpdateCheck } from "../api/updates";
import { useUpdatesStore } from "./updates";

vi.mock("../api/updates", () => ({ checkForUpdates: vi.fn() }));

// The node test env has no localStorage/document and the updates store
// builds the preferences store, which touches both at setup (#2131).
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};
(globalThis as Record<string, unknown>).document = {
  documentElement: { style: { setProperty: () => {} } },
};

const mocked = vi.mocked(checkForUpdates);

describe("updates store (#2463)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mocked.mockReset();
  });

  it("an overlapping runCheck awaits the same in-flight promise", async () => {
    let resolve!: (c: UpdateCheck) => void;
    mocked.mockImplementation(
      () => new Promise<UpdateCheck>((r) => { resolve = r; }),
    );
    const updates = useUpdatesStore();

    const first = updates.runCheck("1.0");
    const second = updates.runCheck("1.0");
    // The dedupe branch must not issue a second command. (Identity of the
    // promise can't be asserted: pinia re-wraps action return values.)
    expect(mocked).toHaveBeenCalledTimes(1);
    expect(updates.checking).toBe(true);

    const result: UpdateCheck = { kind: "up-to-date", currentVersion: "1.0" };
    resolve(result);
    expect(await first).toEqual(result);
    expect(await second).toEqual(result);
    expect(updates.lastCheck).toEqual(result);
    expect(updates.checking).toBe(false);

    // The in-flight promise is cleared: a later check issues a new command.
    mocked.mockResolvedValue(result);
    await updates.runCheck("1.0");
    expect(mocked).toHaveBeenCalledTimes(2);
  });
});