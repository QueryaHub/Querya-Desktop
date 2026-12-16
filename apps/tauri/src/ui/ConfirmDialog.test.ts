//! #2104: the shared confirm dialog — the destructive-run confirm and the
//! dirty-tab-close guard replaced their `window.confirm` calls with it.
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShellStatusStore } from "../stores/shellStatus";
import ConfirmDialog from "./ConfirmDialog.vue";

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(ConfirmDialog, {
    props: {
      open: true,
      title: "Destructive statement",
      message: 'DROP TABLE "users" requires confirmation.',
      preview: "DROP TABLE users",
      confirmLabel: "Run anyway",
      ...overrides,
    },
    attachTo: document.body,
  });
}

describe("ConfirmDialog (#2104)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the message and the SQL preview, and emits confirm", async () => {
    vi.useFakeTimers();
    const wrapper = mountDialog();
    expect(wrapper.text()).toContain("DROP TABLE");
    expect(wrapper.get("[data-testid='confirm-preview']").text()).toBe(
      "DROP TABLE users",
    );

    // The destructive button carries the 3s confirm hold (the spec's
    // «таймер подтверждения на 3 секунды») — it arms after the countdown.
    const accept = wrapper.get("[data-testid='confirm-accept']");
    expect(accept.text()).toContain("(3)");
    await accept.trigger("click");
    expect(wrapper.emitted("confirm")).toBeUndefined();

    vi.advanceTimersByTime(3000);
    await flushPromises();
    expect(accept.text()).toBe("Run anyway");
    await accept.trigger("click");
    expect(wrapper.emitted("confirm")).toBeTruthy();
    expect(wrapper.emitted("cancel")).toBeUndefined();
  });

  it("holdSeconds: 0 arms the accept button at once (#2467)", async () => {
    // The dirty-tab-close guard must not gate «Discard & close» behind
    // the destructive-run countdown.
    vi.useFakeTimers();
    const wrapper = mountDialog({ holdSeconds: 0, confirmLabel: "Discard & close" });
    const accept = wrapper.get("[data-testid='confirm-accept']");
    expect(accept.text()).toBe("Discard & close");
    expect((accept.element as HTMLButtonElement).disabled).toBe(false);
    await accept.trigger("click");
    expect(wrapper.emitted("confirm")).toBeTruthy();
  });

  it("a preview-less request renders no preview block", () => {
    const wrapper = mountDialog({ preview: null });
    expect(wrapper.find("[data-testid='confirm-preview']").exists()).toBe(
      false,
    );
  });

  it("Escape and the scrim cancel", async () => {
    const wrapper = mountDialog();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(wrapper.emitted("cancel")).toHaveLength(1);

    await wrapper.get("[data-testid='confirm-dialog']").trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(2);
  });

  it("copies the preview SQL and reverts the indicator after 2s", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.useFakeTimers();
    const wrapper = mountDialog();

    const copy = wrapper.get("[data-testid='confirm-copy']");
    await copy.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith("DROP TABLE users");
    expect(copy.text()).toBe("Copied");

    vi.advanceTimersByTime(2100);
    await flushPromises();
    expect(copy.text()).toBe("Copy SQL");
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
    const copy = wrapper.get("[data-testid='confirm-copy']");
    await copy.trigger("click");
    await flushPromises();
    expect(copy.text()).toBe("Copy SQL");
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
  });
});
