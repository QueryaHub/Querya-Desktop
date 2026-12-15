//! #2106: the About dialog's portable badge — the Flutter parity block
//! (PreferencesAboutSection): a PORTABLE badge + "Portable Mode Active" +
//! the where-the-data-lives line, shown only when `portable_info` says the
//! app runs portable. The wire (`invoke`) is mocked; the dialog is real.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import AboutDialog from "./AboutDialog.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const APP_INFO = { version: "0.4.0", stack: "tauri2-vue3" };

function mockWire(portable: { portable: boolean; dataDir: string }) {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "app_info") return APP_INFO;
    if (cmd === "portable_info") return portable;
    throw new Error(`unexpected invoke: ${cmd}`);
  });
}

async function mountOpen() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(AboutDialog, {
    props: { open: false },
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  await wrapper.setProps({ open: true });
  await flushPromises();
  return wrapper;
}

describe("AboutDialog portable badge (#2106)", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it("shows the PORTABLE badge when the app runs portable", async () => {
    mockWire({ portable: true, dataDir: "/usb/QueryaData" });
    const wrapper = await mountOpen();

    const block = wrapper.get("[data-testid='about-portable']");
    expect(block.text()).toContain("PORTABLE");
    expect(block.text()).toContain("Portable Mode Active");
    // The where-the-data-lives line — the badge's reason to exist.
    expect(block.text()).toContain("QueryaData");
    expect(block.text()).toContain("keyring");
    // The concrete resolved path (the `dataDir` half of portable_info).
    expect(wrapper.get("[data-testid='about-portable-path']").text()).toBe(
      "/usb/QueryaData",
    );
    expect(wrapper.text()).toContain(APP_INFO.version);
  });

  it("hides the badge when the app runs on OS app-support", async () => {
    mockWire({ portable: false, dataDir: "/home/user/.local/share" });
    const wrapper = await mountOpen();

    expect(wrapper.find("[data-testid='about-portable']").exists()).toBe(false);
    // The dialog itself still works — the badge is additive.
    expect(wrapper.text()).toContain(APP_INFO.version);
  });

  it("a failed portable_info leaves the dialog usable, badge hidden", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "app_info") return APP_INFO;
      if (cmd === "portable_info") throw new Error("boom");
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const wrapper = await mountOpen();

    expect(wrapper.find("[data-testid='about-portable']").exists()).toBe(false);
    expect(wrapper.text()).toContain(APP_INFO.version);
  });
});