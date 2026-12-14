//! #2377: the extensions-folder button — the install directory reveal,
//! with the failure reason visible next to the button.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { extExtensionsDir } from "../api/extensions";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { provideQueryaMotion } from "../motion";
import PreferencesDialog from "./PreferencesDialog.vue";

// The node test env has no localStorage, and the dialog's setup reads
// the stored theme + the preferences store at mount (#2131 precedent —
// same stubs as preferences.test.ts).
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};
// NOTE: no document stub here — the mount needs jsdom's real document
// (createElement); only localStorage falls through to node in this env.

// matchMedia: the motion provider reads the system preference at boot —
// this env does not provide it, and the dialog mounts through it.
if (typeof window.matchMedia !== "function") {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

vi.mock("../api/extensions", () => ({
  extExtensionsDir: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(),
}));

// The dialog reads the motion level from an ancestor provider (App.vue
// provides it at boot) — the test host stands in for App.
const TestHost = defineComponent({
  setup() {
    provideQueryaMotion();
    return () => h(PreferencesDialog, { open: true });
  },
});

async function dialog() {
  const wrapper = mount(TestHost, {
    global: { plugins: [createPinia()] },
  });
  await flushPromises();
  // The extensions-folder button lives in the About category — the rail
  // tile selects it (the default category is General).
  const about = wrapper
    .findAll(".rail-tile")
    .find((tile) => tile.text().includes("About"));
  if (about) await about.trigger("click");
  await flushPromises();
  return wrapper;
}

describe("PreferencesDialog extensions folder (#2377)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(extExtensionsDir).mockReset();
    vi.mocked(revealItemInDir).mockReset();
  });

  it("reveals the install directory", async () => {
    vi.mocked(extExtensionsDir).mockResolvedValue("/home/u/.querya/extensions");
    vi.mocked(revealItemInDir).mockResolvedValue(undefined as never);
    const wrapper = await dialog();
    await wrapper.get("[data-testid='prefs-open-extensions-folder']").trigger("click");
    await flushPromises();
    expect(extExtensionsDir).toHaveBeenCalled();
    expect(revealItemInDir).toHaveBeenCalledWith("/home/u/.querya/extensions");
  });

  /// #2377 review: the dialog INSTANCE persists across close/reopen
  /// (App renders it unconditionally; only the overlay is v-if) — the
  /// C3 convention resets every session-scoped ref, the folder error
  /// included.
  it("the folder failure does not survive a close-reopen", async () => {
    const open = ref(true);
    const Host = defineComponent({
      setup() {
        provideQueryaMotion();
        return () => h(PreferencesDialog, { open: open.value });
      },
    });
    vi.mocked(extExtensionsDir).mockRejectedValue(new Error("no dir here"));
    const wrapper = mount(Host, { global: { plugins: [createPinia()] } });
    await flushPromises();
    const about = wrapper
      .findAll(".rail-tile")
      .find((tile) => tile.text().includes("About"));
    await about!.trigger("click");
    await flushPromises();
    await wrapper.get("[data-testid='prefs-open-extensions-folder']").trigger("click");
    await flushPromises();
    expect(wrapper.get("[role='alert']").text()).toContain("no dir here");
    open.value = false;
    await flushPromises();
    open.value = true;
    await flushPromises();
    const aboutAgain = wrapper
      .findAll(".rail-tile")
      .find((tile) => tile.text().includes("About"));
    await aboutAgain!.trigger("click");
    await flushPromises();
    expect(wrapper.find("[role='alert']").exists()).toBe(false);
  });

  it("shows the failure reason next to the button", async () => {
    vi.mocked(extExtensionsDir).mockRejectedValue(
      new Error("no extensions directory (HOME and USERPROFILE are unset)"),
    );
    const wrapper = await dialog();
    await wrapper.get("[data-testid='prefs-open-extensions-folder']").trigger("click");
    await flushPromises();
    expect(wrapper.get("[role='alert']").text()).toContain("no extensions directory");
    expect(revealItemInDir).not.toHaveBeenCalled();
  });
});