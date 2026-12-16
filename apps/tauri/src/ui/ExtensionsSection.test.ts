//! #2319: the marketplace/updates UI — cards, install/uninstall with
//! progress, the updates comparison and the error states the empty
//! catalog used to hide (M3/M4).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  extExtensionsDir,
  extInstallArchive,
  extInstallMarketplace,
  extMarketplaceList,
  extRegistryScan,
  extUninstall,
  type IndexParseStats,
  type InstalledExtension,
  type MarketplaceEntry,
} from "../api/extensions";
import { listen } from "@tauri-apps/api/event";
import { open as pickFile } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import ExtensionsSection from "./ExtensionsSection.vue";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

vi.mock("../api/extensions", () => ({
  extRegistryScan: vi.fn(),
  extMarketplaceList: vi.fn(),
  extInstallMarketplace: vi.fn(),
  extInstallArchive: vi.fn(),
  extExtensionsDir: vi.fn(),
  extUninstall: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(),
}));

const INSTALLED: InstalledExtension = {
  id: "querya.old-ext",
  name: "Old Extension",
  version: "1.0.0",
  path: "/home/u/.querya/extensions/querya.old-ext",
  executable: "/home/u/.querya/extensions/querya.old-ext/bin",
  spawns: true,
  type: "script",
  sduiPanels: false,
  commands: [],
  source: "install",
};

const CATALOG: MarketplaceEntry[] = [
  {
    id: "querya.old-ext",
    name: "Old Extension",
    description: "An extension with an update.",
    publisher: "QueryaHub",
    version: "1.1.0",
    downloadUrl: "https://example.com/old-1.1.0.zip",
    sha256: "abc",
  },
  {
    id: "querya.fresh",
    name: "Fresh Extension",
    version: "0.2.0",
    downloadUrl: "https://example.com/fresh.zip",
    sha256: "def",
  },
];

/// #2378: the list surface — entries + stats + the stale marker.
function listing(
  entries: MarketplaceEntry[],
  stats: Partial<IndexParseStats> = {},
  stale = false,
) {
  return {
    entries,
    stats: {
      parsed: entries.length,
      kept: entries.length,
      dropped: [],
      // Realistic default: entries exist only under schema 1 — the
      // missing-schema test passes null explicitly.
      schema: 1 as number | null,
      broken: false,
      ...stats,
    },
    stale,
  };
}

function section(props: Record<string, unknown> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(ExtensionsSection, { props, global: { plugins: [pinia] } });
}

/// #2374: an extension that declares sduiPanels gets the Open panel button.
const PANEL_EXT: InstalledExtension = {
  ...INSTALLED,
  id: "querya.hello-panel",
  name: "Hello Panel",
  sduiPanels: true,
};

describe("ExtensionsSection (#2319)", () => {
  beforeEach(() => {
    // #2377: the sideload spies reset with the rest — a leak from the
    // previous test would fail the cancel case's not-to-have-been-called.
    vi.mocked(extInstallArchive).mockReset();
    vi.mocked(extExtensionsDir).mockReset();
    vi.mocked(pickFile).mockReset();
    vi.mocked(revealItemInDir).mockReset();
    vi.mocked(extRegistryScan).mockReset().mockResolvedValue({
      installed: [INSTALLED],
      skipped: [
        { dir: "broken", reason: "manifest.json: expected `,` or `}`", source: "install" },
      ],
      warnings: [],
    });
    vi.mocked(extMarketplaceList).mockReset().mockResolvedValue(listing(CATALOG));
    vi.mocked(extInstallMarketplace).mockReset().mockResolvedValue(INSTALLED);
    vi.mocked(extUninstall).mockReset().mockResolvedValue(undefined);
  });

  it("lists installed extensions WITH the skipped reasons (M5)", async () => {
    const wrapper = section();
    await flushPromises();
    expect(wrapper.get("[data-testid='ext-card-querya.old-ext']").text()).toContain(
      "Old Extension",
    );
    expect(wrapper.get("[data-testid='ext-skipped']").text()).toContain(
      "manifest.json",
    );
  });

  /// #2376: the non-dropping complaints render next to the drops — the
  /// docs contract is the allowlist, so unknown fields/types/capabilities
  /// stay visible instead of dying on the wire.
  it("renders the scan warnings next to the skipped list (#2376)", async () => {
    vi.mocked(extRegistryScan).mockResolvedValue({
      installed: [INSTALLED],
      skipped: [],
      warnings: [
        {
          dir: "foo-bar",
          reason: "unknown manifest fields: futureField",
          source: "install",
        },
      ],
    });
    const wrapper = section();
    await flushPromises();
    expect(wrapper.get("[data-testid='ext-warnings']").text()).toContain(
      "futureField",
    );
    // No skips → the skipped block stays hidden.
    expect(wrapper.find("[data-testid='ext-skipped']").exists()).toBe(false);
  });

  /// #2378: the tab distinguishes empty from broken from incompatible —
  /// the three failure modes used to read as one "empty".
  it("says the index is broken when the document carries no entries", async () => {
    vi.mocked(extMarketplaceList).mockResolvedValue(
      listing([], { parsed: 0, kept: 0, broken: true, schema: 1 }),
    );
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-marketplace']").trigger("click");
    expect(wrapper.get("[data-testid='ext-broken']").text()).toContain("broken");
  });

  it("names the format when the index is incompatible", async () => {
    vi.mocked(extMarketplaceList).mockResolvedValue(
      listing([], { parsed: 0, kept: 0, schema: 2 }),
    );
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-marketplace']").trigger("click");
    expect(wrapper.get("[data-testid='ext-incompatible']").text()).toContain("format 2");
  });

  /// #2378 review: a MISSING schema must not collapse into "empty" —
  /// the unknown reads explicitly.
  it("reads a missing schema as unknown, not empty", async () => {
    vi.mocked(extMarketplaceList).mockResolvedValue(
      listing([], { parsed: 3, kept: 0, schema: null }),
    );
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-marketplace']").trigger("click");
    expect(wrapper.get("[data-testid='ext-incompatible']").text()).toContain(
      "unknown",
    );
  });

  it("keeps the drop reasons visible on an empty index", async () => {
    vi.mocked(extMarketplaceList).mockResolvedValue(
      listing([], {
        parsed: 2,
        kept: 0,
        dropped: ["querya.yanked — yanked", "querya.win-only — no build for linux-x64"],
      }),
    );
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-marketplace']").trigger("click");
    expect(wrapper.get("[data-testid='ext-empty']").text()).toContain("yanked");
    expect(wrapper.get("[data-testid='ext-drops']").text()).toContain("linux-x64");
  });

  it("marks a failed refresh with the stale indicator", async () => {
    vi.mocked(extMarketplaceList).mockResolvedValue(listing(CATALOG, {}, true));
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-marketplace']").trigger("click");
    expect(wrapper.get("[data-testid='ext-stale']").text()).toContain("last-good");
    // The entries still render behind the marker.
    expect(wrapper.find("[data-testid='ext-cat-querya.fresh']").exists()).toBe(true);
  });

  /// #2378: the pre-release ordering — a 1.0.0-beta install with a 1.0.0
  /// index entry IS an offered update (the old compare read them EQUAL:
  /// the discriminating pair is the same core; the 1.1.0 fixture entry
  /// would pass with the old comparator too).
  it("offers a pre-release→release update", async () => {
    const prerelease: InstalledExtension = {
      ...INSTALLED,
      id: "querya.old-ext",
      version: "1.0.0-beta",
    };
    vi.mocked(extRegistryScan).mockResolvedValue({
      installed: [prerelease],
      skipped: [],
      warnings: [],
    });
    const sameCoreCatalog: MarketplaceEntry[] = CATALOG.map((entry) =>
      entry.id === "querya.old-ext" ? { ...entry, version: "1.0.0" } : entry,
    );
    vi.mocked(extMarketplaceList).mockResolvedValue(listing(sameCoreCatalog));
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-updates']").trigger("click");
    expect(wrapper.find("[data-testid='ext-update-querya.old-ext']").exists()).toBe(true);
  });

  it("the marketplace tab installs one click, then rescans", async () => {
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-marketplace']").trigger("click");
    const installBtn = wrapper.get("[data-testid='ext-install-querya.fresh']");
    await installBtn.trigger("click");
    await flushPromises();
    expect(extInstallMarketplace).toHaveBeenCalledWith("querya.fresh");
    // The result is visible and the installed list was re-read.
    expect(wrapper.get("[data-testid='ext-section'] .msg").text()).toContain(
      "Installed querya.fresh",
    );
    expect(extRegistryScan).toHaveBeenCalledTimes(2);
  });

  it("the updates tab offers the newer catalog version", async () => {
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-updates']").trigger("click");
    // querya.old-ext 1.0.0 installed vs 1.1.0 catalog → an update;
    // querya.fresh (never installed) → not.
    expect(wrapper.find("[data-testid='ext-update-querya.old-ext']").exists()).toBe(
      true,
    );
    expect(wrapper.find("[data-testid='ext-update-querya.fresh']").exists()).toBe(
      false,
    );
    await wrapper
      .get("[data-testid='ext-update-btn-querya.old-ext']")
      .trigger("click");
    await flushPromises();
    expect(extInstallMarketplace).toHaveBeenCalledWith("querya.old-ext");
  });

  it("a catalog failure shows the error, not an empty tab (M3)", async () => {
    vi.mocked(extMarketplaceList).mockRejectedValue(new Error("HTTP 503"));
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-tab-marketplace']").trigger("click");
    const alert = wrapper.get("[data-testid='ext-marketplace'] .msg--bad");
    expect(alert.text()).toContain("HTTP 503");
  });

  it("opens a panel for an sduiPanels extension (#2374)", async () => {
    vi.mocked(extRegistryScan).mockResolvedValue({
      installed: [PANEL_EXT],
      skipped: [],
      warnings: [],
    });
    const openPanel = vi.fn();
    const wrapper = section({ openPanel });
    await flushPromises();
    const btn = wrapper.get(
      "[data-testid='ext-open-panel-querya.hello-panel']",
    );
    expect(btn.text()).toBe("Open panel");
    await btn.trigger("click");
    expect(openPanel).toHaveBeenCalledWith("querya.hello-panel");
  });

  /// #2377: the sideload path — a local archive through the picker, the
  /// SAME progress/error components as the marketplace install.
  it("sideloads a local archive through the file picker", async () => {
    vi.mocked(pickFile).mockResolvedValue("/tmp/querya-ext.zip");
    vi.mocked(extInstallArchive).mockResolvedValue(INSTALLED);
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-sideload']").trigger("click");
    await flushPromises();
    expect(extInstallArchive).toHaveBeenCalledWith("/tmp/querya-ext.zip");
    expect(wrapper.get("[data-testid='ext-section'] > .msg").text()).toContain(
      "Installed",
    );
    // The rescan follows the install (the card list refreshes).
    expect(extRegistryScan).toHaveBeenCalledTimes(2);
  });

  it("a cancelled picker installs nothing", async () => {
    vi.mocked(pickFile).mockResolvedValue(null);
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-sideload']").trigger("click");
    await flushPromises();
    expect(extInstallArchive).not.toHaveBeenCalled();
  });

  it("a failed sideload shows the error", async () => {
    vi.mocked(pickFile).mockResolvedValue("/tmp/bad.zip");
    vi.mocked(extInstallArchive).mockRejectedValue(new Error("zip-slip refused"));
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-sideload']").trigger("click");
    await flushPromises();
    expect(wrapper.get("[data-testid='ext-section'] > .msg--bad").text()).toContain(
      "zip-slip",
    );
  });

  /// #2377: the folder button reveals the install directory — the same
  /// resolution the scan uses; a fresh install creates it on first reveal.
  it("opens the extensions folder via the reveal command", async () => {
    vi.mocked(extExtensionsDir).mockResolvedValue("/home/u/.querya/extensions");
    vi.mocked(revealItemInDir).mockResolvedValue(undefined as never);
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-open-folder']").trigger("click");
    await flushPromises();
    expect(extExtensionsDir).toHaveBeenCalled();
    expect(revealItemInDir).toHaveBeenCalledWith("/home/u/.querya/extensions");
  });

  it("no Open panel without sduiPanels or without the callback (#2374)", async () => {
    // INSTALLED (the default fixture) declares no panels → no button even
    // with the callback wired.
    const noPanels = section({ openPanel: vi.fn() });
    await flushPromises();
    expect(
      noPanels.find("[data-testid='ext-open-panel-querya.old-ext']").exists(),
    ).toBe(false);
    // A panel extension WITHOUT the callback → the section renders the
    // affordance nowhere (App owns the dialog; absent prop = absent entry).
    vi.mocked(extRegistryScan).mockResolvedValue({
      installed: [PANEL_EXT],
      skipped: [],
      warnings: [],
    });
    const noCallback = section();
    await flushPromises();
    expect(
      noCallback.find("[data-testid='ext-open-panel-querya.hello-panel']").exists(),
    ).toBe(false);
  });

  it("a listen() resolving after unmount tears itself down (#2464)", async () => {
    // The dialog can close while listen() is still pending — the late
    // resolution must call its own unlisten, not leak the listener.
    let resolveListen!: (fn: () => void) => void;
    vi.mocked(listen).mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveListen = r as (fn: () => void) => void;
        }),
    );
    const lateUnlisten = vi.fn();
    const wrapper = section();
    wrapper.unmount();
    resolveListen(lateUnlisten);
    await flushPromises();
    expect(lateUnlisten).toHaveBeenCalledTimes(1);
  });

  it("uninstall removes and rescans", async () => {
    const wrapper = section();
    await flushPromises();
    await wrapper.get("[data-testid='ext-uninstall']").trigger("click");
    await flushPromises();
    expect(extUninstall).toHaveBeenCalledWith("querya.old-ext");
    expect(extRegistryScan).toHaveBeenCalledTimes(2);
    expect(wrapper.get("[data-testid='ext-section'] .msg").text()).toContain(
      "Removed querya.old-ext",
    );
  });
});