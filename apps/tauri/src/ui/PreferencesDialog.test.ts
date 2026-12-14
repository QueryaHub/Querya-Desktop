//! #2377: the extensions-folder button — the install directory reveal,
//! with the failure reason visible next to the button.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { extExtensionsDir } from "../api/extensions";
import {
  themesCopy,
  themesDir,
  themesInstallUrl,
  themesList,
  themesRead,
  type ThemeEntry,
  type ThemesInstallProgress,
} from "../api/themes";
import { readFileSync } from "node:fs";
import { open as pickThemeFile } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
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

// #2387/#2439: the themes wire — the dialog calls themesList on open (the
// scan refresh) and the theme store's selectTheme rides themesRead, so every
// test in this file gets the mock.
vi.mock("../api/themes", () => ({
  themesCopy: vi.fn(),
  themesDir: vi.fn(),
  themesInstallUrl: vi.fn(),
  themesList: vi.fn(),
  themesRead: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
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
// ── Theme actions (#2387) ───────────────────────────────────────────────
// The Rust themes surface behind the Appearance card's buttons: the
// folder reveal, the scan status WITH its skip reasons, the file-picker
// import, and the URL install with its progress + error states.
describe("PreferencesDialog theme actions (#2387)", () => {
  type ProgressHandler = (event: { payload: ThemesInstallProgress }) => void;

  beforeEach(() => {
    setActivePinia(createPinia());
    mem.clear();
    vi.mocked(themesCopy).mockReset();
    vi.mocked(themesDir).mockReset();
    vi.mocked(themesInstallUrl).mockReset();
    vi.mocked(themesList).mockReset();
    vi.mocked(themesRead).mockReset();
    vi.mocked(pickThemeFile).mockReset();
    vi.mocked(revealItemInDir).mockReset();
    vi.mocked(listen).mockReset();
    vi.mocked(listen).mockResolvedValue(() => {});
  });

  function entry(id: string): ThemeEntry {
    return {
      id,
      name: id === "picked" ? "Picked" : id === "remote" ? "Remote" : `Theme ${id}`,
      format: "vscode",
      isDark: true,
      contentHash: "811c9dc5",
      fileName: `${id}.json`,
      path: `/home/u/.querya/themes/${id}.json`,
    };
  }

  /// Mount + select the Appearance category — the theme-actions card's
  /// home (the `dialog()` helper above selects About).
  async function themeDialog() {
    const wrapper = mount(TestHost, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    const appearance = wrapper
      .findAll(".rail-tile")
      .find((tile) => tile.text().includes("Appearance"));
    await appearance!.trigger("click");
    await flushPromises();
    return wrapper;
  }

  it("reveals the themes directory", async () => {
    vi.mocked(themesDir).mockResolvedValue("/home/u/.querya/themes");
    vi.mocked(revealItemInDir).mockResolvedValue(undefined as never);
    const wrapper = await themeDialog();
    await wrapper
      .get("[data-testid='prefs-open-themes-folder']")
      .trigger("click");
    await flushPromises();
    expect(themesDir).toHaveBeenCalled();
    expect(revealItemInDir).toHaveBeenCalledWith("/home/u/.querya/themes");
  });

  it("shows the scan count and every skip WITH its reason", async () => {
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("a"), entry("b")],
      skipped: [{ file: "broken.json", reason: "Invalid JSON: expected value" }],
    });
    const wrapper = await themeDialog();
    await wrapper.get("[data-testid='prefs-refresh-themes']").trigger("click");
    await flushPromises();
    const status = wrapper.get("[data-testid='prefs-theme-scan']").text();
    expect(status).toContain("2 themes");
    expect(status).toContain("1 skipped");
    const skips = wrapper.get("[data-testid='prefs-theme-skips']").text();
    expect(skips).toContain("broken.json");
    expect(skips).toContain("Invalid JSON: expected value");
  });

  it("imports a picked theme file", async () => {
    vi.mocked(pickThemeFile).mockResolvedValue("/tmp/picked.json" as never);
    vi.mocked(themesCopy).mockResolvedValue(entry("picked"));
    vi.mocked(themesList).mockResolvedValue({ themes: [], skipped: [] });
    const wrapper = await themeDialog();
    await wrapper.get("[data-testid='prefs-import-theme']").trigger("click");
    await flushPromises();
    expect(themesCopy).toHaveBeenCalledWith("/tmp/picked.json");
    expect(wrapper.get("[data-testid='prefs-theme-msg']").text()).toContain(
      "Imported Picked.",
    );
  });

  it("an import failure shows its reason", async () => {
    vi.mocked(pickThemeFile).mockResolvedValue("/tmp/bad.json" as never);
    vi.mocked(themesCopy).mockRejectedValue(
      new Error("Invalid JSON: expected value at line 1 column 2"),
    );
    const wrapper = await themeDialog();
    await wrapper.get("[data-testid='prefs-import-theme']").trigger("click");
    await flushPromises();
    const msg = wrapper.get("[data-testid='prefs-theme-msg']");
    expect(msg.text()).toContain("Invalid JSON");
    expect(msg.classes()).toContain("msg--bad");
  });

  it("installs from a URL with the checksum and closes the form", async () => {
    vi.mocked(themesInstallUrl).mockResolvedValue(entry("remote"));
    vi.mocked(themesList).mockResolvedValue({ themes: [], skipped: [] });
    const wrapper = await themeDialog();
    await wrapper.get("[data-testid='prefs-install-theme-url']").trigger("click");
    await flushPromises();
    expect(
      wrapper.find("[data-testid='prefs-url-install-form']").exists(),
    ).toBe(true);
    // The Install button stays disabled until a URL is typed.
    const run = wrapper.get("[data-testid='prefs-url-install-run']");
    expect(run.attributes("disabled")).toBeDefined();
    await wrapper.get("#pref-theme-url").setValue("https://e.test/theme.json");
    await wrapper.get("#pref-theme-sha256").setValue("abc123");
    await wrapper.get("[data-testid='prefs-url-install-run']").trigger("click");
    await flushPromises();
    expect(themesInstallUrl).toHaveBeenCalledWith(
      "https://e.test/theme.json",
      "abc123",
    );
    expect(wrapper.get("[data-testid='prefs-theme-msg']").text()).toContain(
      "Installed Remote from URL.",
    );
    // A successful install closes the form.
    expect(
      wrapper.find("[data-testid='prefs-url-install-form']").exists(),
    ).toBe(false);
  });

  it("paints the install progress while it runs", async () => {
    let emit: ProgressHandler | undefined;
    vi.mocked(listen).mockImplementation(((
      _event: string,
      handler: ProgressHandler,
    ) => {
      emit = handler;
      return Promise.resolve(() => {});
    }) as never);
    let resolveInstall: ((entry: ThemeEntry) => void) | undefined;
    vi.mocked(themesInstallUrl).mockReturnValue(
      new Promise((resolve) => {
        resolveInstall = resolve;
      }),
    );
    const wrapper = await themeDialog();
    await wrapper.get("[data-testid='prefs-install-theme-url']").trigger("click");
    await flushPromises();
    await wrapper.get("#pref-theme-url").setValue("https://e.test/t.json");
    await wrapper.get("[data-testid='prefs-url-install-run']").trigger("click");
    await flushPromises();
    expect(emit).toBeDefined();
    emit!({ payload: { phase: "download", percent: 0.1 } });
    await flushPromises();
    const progress = wrapper.get("[data-testid='prefs-theme-progress']").text();
    expect(progress).toContain("download");
    expect(progress).toContain("10%");
    resolveInstall!(entry("remote"));
    await flushPromises();
    // The bar dies with the operation — no stray progress after the fact.
    expect(
      wrapper.find("[data-testid='prefs-theme-progress']").exists(),
    ).toBe(false);
  });

  it("the URL-install failure shows its reason and keeps the form", async () => {
    vi.mocked(themesInstallUrl).mockRejectedValue(
      new Error("Checksum mismatch. Theme was not installed."),
    );
    const wrapper = await themeDialog();
    await wrapper.get("[data-testid='prefs-install-theme-url']").trigger("click");
    await flushPromises();
    await wrapper.get("#pref-theme-url").setValue("https://e.test/t.json");
    await wrapper.get("[data-testid='prefs-url-install-run']").trigger("click");
    await flushPromises();
    const msg = wrapper.get("[data-testid='prefs-theme-msg']");
    expect(msg.text()).toContain("Checksum mismatch");
    expect(msg.classes()).toContain("msg--bad");
    // The form survives the failure — the URL stays typed for a retry.
    expect(
      wrapper.find("[data-testid='prefs-url-install-form']").exists(),
    ).toBe(true);
  });

  /// C3: the dialog INSTANCE persists across close/reopen — the
  /// theme session state (scan, msg, error, in-flight form) resets with
  /// it, and the reopen re-runs the scan.
  it("the theme state does not survive a close-reopen", async () => {
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("a")],
      skipped: [],
    });
    vi.mocked(themesDir).mockRejectedValue(
      new Error("no themes directory (HOME and USERPROFILE are unset)"),
    );
    const open = ref(true);
    const Host = defineComponent({
      setup() {
        provideQueryaMotion();
        return () => h(PreferencesDialog, { open: open.value });
      },
    });
    const wrapper = mount(Host, { global: { plugins: [createPinia()] } });
    await flushPromises();
    const appearance = wrapper
      .findAll(".rail-tile")
      .find((tile) => tile.text().includes("Appearance"));
    await appearance!.trigger("click");
    await flushPromises();
    await wrapper.get("[data-testid='prefs-refresh-themes']").trigger("click");
    await flushPromises();
    expect(wrapper.get("[data-testid='prefs-theme-scan']").text()).toContain(
      "1 theme",
    );
    await wrapper
      .get("[data-testid='prefs-open-themes-folder']")
      .trigger("click");
    await flushPromises();
    expect(wrapper.get("[data-testid='prefs-theme-error']").text()).toContain(
      "no themes directory",
    );
    open.value = false;
    await flushPromises();
    open.value = true;
    await flushPromises();
    const appearanceAgain = wrapper
      .findAll(".rail-tile")
      .find((tile) => tile.text().includes("Appearance"));
    await appearanceAgain!.trigger("click");
    await flushPromises();
    // The error is gone (the reset cleared it)…
    expect(
      wrapper.find("[data-testid='prefs-theme-error']").exists(),
    ).toBe(false);
    // …and the reopen re-ran the scan (the watch loads on open).
    expect(wrapper.get("[data-testid='prefs-theme-scan']").text()).toContain(
      "1 theme",
    );
  });
});
// ── Theme picker (#2439) ────────────────────────────────────────────────
// The picker lists every scanned entry as a row; applying rides the theme
// store (loadThemeFromPath + themesRead → CSS vars / data-theme / repaint
// signal) and persists the selection. The store's DOM half is the real
// thing here — only the themes wire is mocked.
describe("PreferencesDialog theme picker (#2439)", () => {
  const oneDarkRaw = readFileSync(
    `${process.cwd()}/fixtures/themes/one_dark.json`,
    "utf8",
  );
  const root = document.documentElement;

  beforeEach(() => {
    setActivePinia(createPinia());
    mem.clear();
    vi.mocked(themesList).mockReset();
    vi.mocked(themesRead).mockReset();
    root.removeAttribute("data-theme");
    root.removeAttribute("data-palette");
    root.style.removeProperty("--q-canvas");
    root.style.removeProperty("--q-sidebar-bg");
  });

  afterEach(() => {
    root.removeAttribute("data-theme");
    root.removeAttribute("data-palette");
    root.style.removeProperty("--q-canvas");
    root.style.removeProperty("--q-sidebar-bg");
  });

  function entry(id: string): ThemeEntry {
    return {
      id,
      name: `Theme ${id}`,
      format: "vscode",
      isDark: true,
      contentHash: "811c9dc5",
      fileName: `${id}.json`,
      path: `/home/u/.querya/themes/${id}.json`,
    };
  }

  /// Mount + select the Appearance category (the picker's home) + run the
  /// scan — the mounted-with-open=true host never flips the open watch, so
  /// the Refresh click is what loads the scan (the #2387 tests' pattern).
  async function themeDialog() {
    const wrapper = mount(TestHost, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    const appearance = wrapper
      .findAll(".rail-tile")
      .find((tile) => tile.text().includes("Appearance"));
    await appearance!.trigger("click");
    await flushPromises();
    await wrapper.get("[data-testid='prefs-refresh-themes']").trigger("click");
    await flushPromises();
    return wrapper;
  }

  it("lists every scanned theme with its format + brightness badges", async () => {
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("a"), entry("b")],
      skipped: [],
    });
    const wrapper = await themeDialog();
    const rows = wrapper.findAll("[data-testid^='prefs-theme-row-']");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text()).toContain("Theme a");
    expect(rows[0]!.text()).toContain("VS Code");
    expect(rows[0]!.text()).toContain("Dark");
  });

  it("clicking a row applies through the store and persists the selection", async () => {
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("a")],
      skipped: [],
    });
    vi.mocked(themesRead).mockResolvedValue(oneDarkRaw);
    const wrapper = await themeDialog();
    await wrapper.get("[data-testid='prefs-theme-row-a']").trigger("click");
    await flushPromises();
    // The apply rode loadThemeFromPath → themesRead for the entry's path.
    expect(themesRead).toHaveBeenCalledWith("/home/u/.querya/themes/a.json");
    // The workbench half: the sideBar.background var + the mode attr.
    expect(root.style.getPropertyValue("--q-sidebar-bg")).toBe("#21252b");
    expect(root.getAttribute("data-theme")).toBe("dark");
    // The #2385 repaint signal names the applied palette.
    expect(root.getAttribute("data-palette")).toBe("a");
    // The selection persists (the store's storage key).
    expect(mem.get("querya.theme.selected")).toContain('"id":"a"');
    // The applied row is marked.
    expect(wrapper.get("[data-testid='prefs-theme-row-a']").classes()).toContain(
      "on",
    );
  });

  it("a load failure renders the selectionError voice, nothing applies", async () => {
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("a")],
      skipped: [],
    });
    vi.mocked(themesRead).mockRejectedValue(
      new Error("theme file not found: /home/u/.querya/themes/a.json"),
    );
    const wrapper = await themeDialog();
    await wrapper.get("[data-testid='prefs-theme-row-a']").trigger("click");
    await flushPromises();
    expect(wrapper.get("[data-testid='prefs-theme-selection-error']").text()).toContain(
      "theme file not found",
    );
    expect(wrapper.get("[data-testid='prefs-theme-row-a']").classes()).not.toContain(
      "on",
    );
    expect(root.style.getPropertyValue("--q-sidebar-bg")).toBe("");
  });

  it("the empty folder state names the import paths", async () => {
    vi.mocked(themesList).mockResolvedValue({ themes: [], skipped: [] });
    const wrapper = await themeDialog();
    expect(wrapper.get("[data-testid='prefs-theme-empty']").text()).toContain(
      "No themes",
    );
    expect(
      wrapper.find("[data-testid^='prefs-theme-row-']").exists(),
    ).toBe(false);
  });
});

describe("PreferencesDialog obscured gate (#2390)", () => {
  /// The Theme Studio mounts OVER the preferences — the window-level Escape
  /// belongs to the topmost dialog, so the obscured Preferences ignores it.
  it("an obscured Preferences stops consuming window keys", async () => {
    const Host = defineComponent({
      setup() {
        provideQueryaMotion();
        return () => h(PreferencesDialog, { open: true, obscured: true });
      },
    });
    const wrapper = mount(Host, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.emitted("close")).toBeUndefined();
  });
});
