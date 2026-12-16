//! #2104: the DDL viewer dialog — the Flutter DDL dialog parity (read-only
//! CREATE text + the reverting Copy-SQL indicator).
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShellStatusStore } from "../stores/shellStatus";
import DdlDialog from "./DdlDialog.vue";

const DDL = "CREATE TABLE users (\n  id INTEGER PRIMARY KEY\n)";

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(DdlDialog, {
    props: { open: true, title: "Table DDL · users", ddl: DDL, ...overrides },
    attachTo: document.body,
  });
}

describe("DdlDialog (#2104)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the DDL and closes", async () => {
    const wrapper = mountDialog();
    expect(wrapper.get("[data-testid='ddl-text']").text()).toBe(DDL);

    const buttons = wrapper.findAll("footer button");
    await buttons[0]!.trigger("click");
    expect(wrapper.emitted("close")).toBeTruthy();
  });

  it("Escape and the scrim close", async () => {
    const wrapper = mountDialog();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(wrapper.emitted("close")).toHaveLength(1);

    await wrapper.get("[data-testid='ddl-dialog']").trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(2);
  });

  it("copies the DDL and reverts the indicator after 2s", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.useFakeTimers();
    const wrapper = mountDialog();

    const copyButton = wrapper.findAll("header button")[0]!;
    await copyButton.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(DDL);
    expect(copyButton.text()).toBe("Copied");

    // The indicator reverts (the Flutter copy-SQL timer).
    vi.advanceTimersByTime(2100);
    await flushPromises();
    expect(copyButton.text()).toBe("Copy");
  });

  /// #2471: a denied clipboard permission is a named voice, not an
  /// unhandled rejection over a dead Copy button.
  it("a clipboard rejection names the voice, no Copied indicator", async () => {
    setActivePinia(createPinia());
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const wrapper = mountDialog();
    const copyButton = wrapper.findAll("header button")[0]!;
    await copyButton.trigger("click");
    await flushPromises();
    expect(copyButton.text()).toBe("Copy");
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
  });
});
