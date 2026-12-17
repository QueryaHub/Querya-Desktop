//! #2390: the Theme Studio dialog — the draft loads from the applied theme
//! (or the selected entry's manifest), every edit previews through the
//! store's apply-without-persist contract, and the export writes the
//! round-trip-validated v1 JSON through the save dialog + write_text_file.
//! The wire (themesRead / themesList / invoke / plugin-dialog save) is
//! mocked; the draft, the parser and the store are the real thing.
import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { save as pickSavePath } from "@tauri-apps/plugin-dialog";
import { themesList, themesRead, type ThemeEntry, type ThemeScan } from "../api/themes";
import { useThemeStore } from "../stores/theme";
import { provideQueryaMotion } from "../motion";
import ThemeStudioDialog from "./ThemeStudioDialog.vue";

vi.mock("../api/themes", () => ({
  themesList: vi.fn(),
  themesRead: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

// The preferences.test.ts / PreferencesDialog.test.ts precedent: this env
// falls localStorage through to node — the store reads it at setup.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};

// The motion provider reads the system preference at boot (the
// PreferencesDialog.test.ts precedent — the test host stands in for App).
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

function fixtureRaw(name: string): string {
  return readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");
}

function entry(id: string, overrides: Partial<ThemeEntry> = {}): ThemeEntry {
  return {
    id,
    name: id,
    format: "queryaCustom",
    isDark: true,
    contentHash: "811c9dc5",
    fileName: `${id}.json`,
    path: `/themes/${id}.json`,
    ...overrides,
  };
}

/** The dialog loads its draft when it OPENS — the store state (a selection,
 * a scan) must exist before the mount, hence the setup callback runs first.
 * The host wires `close` like App.vue does, so Done/Escape flip `open`. */
async function studio(
  setup?: (store: ReturnType<typeof useThemeStore>) => void,
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useThemeStore();
  setup?.(store);
  const open = ref(true);
  const Host = defineComponent({
    setup() {
      provideQueryaMotion();
      return () =>
        h(ThemeStudioDialog, {
          open: open.value,
          onClose: () => {
            open.value = false;
          },
        });
    },
  });
  const wrapper = mount(Host, { global: { plugins: [pinia] } });
  await flushPromises();
  return { wrapper, store, open };
}

beforeEach(() => {
  vi.mocked(themesList).mockReset();
  vi.mocked(themesRead).mockReset();
  vi.mocked(invoke).mockReset();
  vi.mocked(pickSavePath).mockReset();
  vi.mocked(themesList).mockResolvedValue({ themes: [], skipped: [] });
  vi.mocked(invoke).mockResolvedValue(undefined);
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ThemeStudioDialog (#2390)", () => {
  it("opens on the applied preset and previews it (apply-without-persist)", async () => {
    const { wrapper, store } = await studio();
    // The full token set renders: 24 interface + 14 editor + 13 workbench.
    const rows = wrapper.findAll("[data-testid^='studio-hex-']");
    expect(rows).toHaveLength(51);
    expect(store.previewActive).toBe(true);
    expect(wrapper.get("[data-testid='studio-info']").text()).toContain(
      "Querya Dark",
    );
    // Nothing persisted: the selection stayed empty.
    expect(store.selectedId).toBeNull();
  });

  it("a selected queryaCustom entry edits its manifest", async () => {
    vi.mocked(themesRead).mockResolvedValue(
      fixtureRaw("querya_custom_dark.json"),
    );
    const { wrapper } = await studio((s) => {
      s.scan = {
        themes: [entry("fixture-custom-dark")],
        skipped: [],
      };
      s.selectedId = "fixture-custom-dark";
    });
    expect(wrapper.get("[data-testid='studio-info']").text()).toContain(
      "Fixture Custom Dark",
    );
    // The manifest's own primary — the draft keeps the source string until
    // an edit normalizes it.
    const hex = wrapper.get("[data-testid='studio-hex-interface-primary']");
    expect((hex.element as HTMLInputElement).value).toBe("#38BDF8");
  });

  it("an edit previews live through the store and the repaint signal", async () => {
    vi.useFakeTimers();
    const { wrapper, store } = await studio();
    const before = store.appliedTheme?.colors.primary;
    const hex = wrapper.get("[data-testid='studio-hex-interface-primary']");
    await hex.setValue("#ff00aa");
    await hex.trigger("change");
    vi.advanceTimersByTime(150);
    await flushPromises();
    expect(store.previewActive).toBe(true);
    const after = store.appliedTheme?.colors.primary;
    expect(after).not.toBe(before);
    // The repaint signal names the export id (a theme-source draft exports
    // as an edited copy).
    expect(
      document.documentElement.getAttribute("data-palette"),
    ).toBe("querya-dark-edited");
  });

  it("clears the debounced preview on unmount, not only on close (#2731)", async () => {
    vi.useFakeTimers();
    const { wrapper, store } = await studio();
    const before = store.appliedTheme?.colors.primary;
    const hex = wrapper.get("[data-testid='studio-hex-interface-primary']");
    await hex.setValue("#ff00aa");
    await hex.trigger("change");
    // Unmount WITHOUT a close: a scheduled previewNow must not fire on a
    // dead component — the timer rides with the component.
    wrapper.unmount();
    vi.advanceTimersByTime(200);
    await flushPromises();
    expect(store.appliedTheme?.colors.primary).toBe(before);
  });

  it("an invalid hex shows the error voice and leaves the draft alone", async () => {
    const { wrapper, store } = await studio();
    const hex = wrapper.get("[data-testid='studio-hex-editor-comment']");
    await hex.setValue("not-a-color");
    await hex.trigger("change");
    expect(wrapper.get("[data-testid='studio-error']").text()).toContain(
      "not-a-color",
    );
    expect(store.previewActive).toBe(true);
  });

  it("a failed hex edit snaps the box back to the draft value", async () => {
    const { wrapper } = await studio();
    const hex = wrapper.get("[data-testid='studio-hex-editor-comment']");
    await hex.setValue("not-a-color");
    await hex.trigger("change");
    expect(wrapper.find("[data-testid='studio-error']").exists()).toBe(true);
    // No stale DOM text: the box shows the draft, not the failed input.
    expect((hex.element as HTMLInputElement).value).toBe("#6a9955");
  });

  it("the swatch keeps a translucent token's alpha byte", async () => {
    const { wrapper } = await studio();
    // The dark preset's bracket match is 0x33006400 — the color input is
    // opaque-only, so re-swatching must not silently solidify the token.
    const swatch = wrapper.get(
      "[data-testid='studio-swatch-editor-bracketMatch']",
    );
    await swatch.setValue("#112233");
    await flushPromises();
    const hex = wrapper.get("[data-testid='studio-hex-editor-bracketMatch']");
    expect((hex.element as HTMLInputElement).value).toBe("#33112233");
  });

  it("closing during the load never previews", async () => {
    // The executor assigns synchronously — definite assignment, the
    // closure's write is invisible to control-flow analysis.
    let resolveRead!: (v: string) => void;
    vi.mocked(themesRead).mockReturnValue(
      new Promise<string>((resolve) => {
        resolveRead = resolve;
      }),
    );
    const { store, open } = await studio((s) => {
      s.scan = { themes: [entry("fixture-custom-dark")], skipped: [] };
      s.selectedId = "fixture-custom-dark";
    });
    // The load is in flight on the deferred read — close before it lands.
    open.value = false;
    await flushPromises();
    resolveRead(fixtureRaw("querya_custom_dark.json"));
    await flushPromises();
    expect(store.previewActive).toBe(false);
  });

  it("export saves the v1 JSON through the save dialog and rescans", async () => {
    vi.mocked(pickSavePath).mockResolvedValue("/home/u/.querya/themes/my-theme.json");
    const { wrapper } = await studio();
    await wrapper.get("[data-testid='studio-export']").trigger("click");
    await flushPromises();
    expect(pickSavePath).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: "querya-dark-edited.json",
        filters: [{ name: "Querya theme", extensions: ["json"] }],
      }),
    );
    expect(invoke).toHaveBeenCalledWith(
      "write_text_file",
      expect.objectContaining({ path: "/home/u/.querya/themes/my-theme.json" }),
    );
    const writeArgs = vi.mocked(invoke).mock.calls[0][1] as {
      path: string;
      contents: string;
    };
    const json = JSON.parse(writeArgs.contents) as Record<string, unknown>;
    expect(json["schema"]).toBe("querya.theme.v1");
    expect(json["id"]).toBe("querya-dark-edited");
    // The full token set — the flutter 10-field wart, gone.
    expect(Object.keys(json["shadcn_colors"] as object)).toHaveLength(24);
    expect(Object.keys(json["editor_colors"] as object)).toHaveLength(26);
    expect(wrapper.get("[data-testid='studio-saved']").text()).toContain(
      "my-theme.json",
    );
    expect(themesList).toHaveBeenCalled();
  });

  it("export during an in-flight scan says the catalog may miss the file, even if the scan lands first (#2469)", async () => {
    // The race: the dialog-open rescan is in flight when export runs
    // (refreshScan no-ops), and the scan finishes during export's own await.
    // The saved message must still admit the write predates the scan —
    // capturing `scanning` after the await would read false and lie "Saved".
    let resolveList!: (v: ThemeScan) => void;
    vi.mocked(themesList).mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );
    let resolvePath!: (v: string | null) => void;
    vi.mocked(pickSavePath).mockReturnValue(
      new Promise((resolve) => {
        resolvePath = resolve;
      }),
    );
    let resolveWrite!: () => void;
    vi.mocked(invoke).mockReturnValue(
      new Promise<void>((resolve) => {
        resolveWrite = resolve;
      }),
    );
    const { wrapper, store } = await studio((s) => {
      // A scan is already in flight when export runs (its own refreshScan
      // no-ops), started on a deferred list that has not landed yet.
      void s.refreshScan();
    });
    expect(store.scanning).toBe(true);
    await wrapper.get("[data-testid='studio-export']").trigger("click");
    // The save dialog lands; export now waits on the write.
    resolvePath("/home/u/.querya/themes/my-theme.json");
    await flushPromises();
    // The write resolves while the scan is still in flight; the scan lands
    // in the same tick, just behind the write's continuation. Export's
    // refreshScan no-ops (the scan WAS in flight), and the queue drains
    // export-then-scan: the pre-fix code read `scanning` after the scan
    // landed, saw false, and answered a plain "Saved" — hiding that the
    // scan predates the write. The message must remember the capture.
    resolveWrite();
    resolveList({ themes: [], skipped: [] });
    await flushPromises();
    expect(store.scanning).toBe(false);
    expect(wrapper.get("[data-testid='studio-saved']").text()).toContain(
      "already in flight",
    );
  });

  it("the save dialog's Cancel writes nothing", async () => {
    vi.mocked(pickSavePath).mockResolvedValue(null);
    const { wrapper } = await studio();
    await wrapper.get("[data-testid='studio-export']").trigger("click");
    await flushPromises();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("Done ends the preview — the pre-preview state returns", async () => {
    const { wrapper, store, open } = await studio();
    expect(store.previewActive).toBe(true);
    await wrapper.get("[data-testid='studio-done']").trigger("click");
    await flushPromises();
    expect(open.value).toBe(false);
    expect(store.previewActive).toBe(false);
    expect(store.selectedId).toBeNull();
  });

  it("Escape closes — the preview contract ends with the dialog", async () => {
    const { store, open } = await studio();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(open.value).toBe(false);
    expect(store.previewActive).toBe(false);
  });
});