//! #2107: the startup recovery screen — the four Flutter disaster-recovery
//! actions ride the recovery commands. The open actions (retry / unlock /
//! safe mode) hand startup back via `recovered`; the backup only reports
//! where the snapshot landed.
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import StartupRecovery from "./StartupRecovery.vue";

const recovery = vi.hoisted(() => ({
  profilesRetryOpen: vi.fn(),
  profilesUnlockDatabase: vi.fn(),
  profilesBackupDatabase: vi.fn(),
  profilesSafeMode: vi.fn(),
}));
vi.mock("../api/recovery", () => recovery);

const ERROR = 'file is not a database: "querya.db"';

function mountScreen() {
  return mount(StartupRecovery, {
    props: { error: ERROR },
    attachTo: document.body,
  });
}

describe("StartupRecovery (#2107)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the startup error and the four recovery actions", () => {
    const wrapper = mountScreen();
    expect(wrapper.find("[data-testid='startup-recovery']").exists()).toBe(true);
    expect(wrapper.text()).toContain("Database Recovery");
    expect(wrapper.get("[data-testid='recovery-error']").text()).toContain(
      "file is not a database",
    );
    expect(wrapper.text()).toContain("Retry Opening");
    expect(wrapper.text()).toContain("Unlock Database (Clear WAL)");
    expect(wrapper.text()).toContain("Export / Backup querya.db");
    expect(wrapper.text()).toContain("Start in Safe Mode");
  });

  it("retry failure reports the error and keeps the screen up", async () => {
    recovery.profilesRetryOpen.mockRejectedValue({
      kind: "db",
      message: "file is not a database",
    });
    const wrapper = mountScreen();
    await wrapper.get("[data-testid='recovery-retry']").trigger("click");
    await flushPromises();
    expect(recovery.profilesRetryOpen).toHaveBeenCalled();
    expect(wrapper.get("[data-testid='recovery-status']").text()).toContain(
      "Retry failed: file is not a database",
    );
    expect(wrapper.emitted("recovered")).toBeUndefined();
  });

  it("retry success hands startup back", async () => {
    recovery.profilesRetryOpen.mockResolvedValue(undefined);
    const wrapper = mountScreen();
    await wrapper.get("[data-testid='recovery-retry']").trigger("click");
    await flushPromises();
    expect(wrapper.emitted("recovered")).toHaveLength(1);
  });

  it("unlock rides the lock-removal action and hands startup back", async () => {
    recovery.profilesUnlockDatabase.mockResolvedValue(undefined);
    const wrapper = mountScreen();
    await wrapper.get("[data-testid='recovery-unlock']").trigger("click");
    await flushPromises();
    expect(recovery.profilesUnlockDatabase).toHaveBeenCalled();
    expect(wrapper.emitted("recovered")).toHaveLength(1);
  });

  it("unlock failure names the failed open", async () => {
    recovery.profilesUnlockDatabase.mockRejectedValue("database is locked");
    const wrapper = mountScreen();
    await wrapper.get("[data-testid='recovery-unlock']").trigger("click");
    await flushPromises();
    expect(wrapper.get("[data-testid='recovery-status']").text()).toContain(
      "Unlock attempted, but database failed to open: database is locked",
    );
    expect(wrapper.emitted("recovered")).toBeUndefined();
  });

  it("backup reports the snapshot path and stays on the screen", async () => {
    recovery.profilesBackupDatabase.mockResolvedValue(
      "/tmp/querya.db.corrupted.2026-12-15.bak",
    );
    const wrapper = mountScreen();
    await wrapper.get("[data-testid='recovery-backup']").trigger("click");
    await flushPromises();
    expect(recovery.profilesBackupDatabase).toHaveBeenCalled();
    expect(wrapper.get("[data-testid='recovery-status']").text()).toContain(
      "Backup saved to: /tmp/querya.db.corrupted.2026-12-15.bak",
    );
    expect(wrapper.emitted("recovered")).toBeUndefined();
  });

  it("safe mode launches Querya", async () => {
    recovery.profilesSafeMode.mockResolvedValue(undefined);
    const wrapper = mountScreen();
    await wrapper.get("[data-testid='recovery-safe-mode']").trigger("click");
    await flushPromises();
    expect(recovery.profilesSafeMode).toHaveBeenCalled();
    expect(wrapper.emitted("recovered")).toHaveLength(1);
  });

  it("disables every action while one is in flight", async () => {
    let settle: () => void = () => {};
    recovery.profilesRetryOpen.mockReturnValue(
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    const wrapper = mountScreen();
    await wrapper.get("[data-testid='recovery-retry']").trigger("click");
    expect(wrapper.get("[data-testid='recovery-unlock']").attributes("disabled")).toBeDefined();
    settle();
    await flushPromises();
    expect(wrapper.get("[data-testid='recovery-unlock']").attributes("disabled")).toBeUndefined();
    expect(wrapper.emitted("recovered")).toHaveLength(1);
  });
});