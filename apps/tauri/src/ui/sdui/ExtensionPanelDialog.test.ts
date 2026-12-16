//! #2296: the extension-panel dialog's lifecycle — boot, error state,
//! action round-trips, close paths and the mid-boot race (C125/U2) —
//! mounted in jsdom against a mocked extension host. #2374 generalized the
//! dialog: it mounts ANY extension by id (the tests use the hello sample's).
//! App.vue keeps the dialog mounted and flips `open`, so every test starts
//! closed and opens it, exactly like the shell does.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  extHostCall,
  extHostStop,
  mountExtensionPanel,
} from "../../api/extensions";
import { SAMPLE_HELLO_PANEL_DESCRIPTOR } from "../../sdui/sampleHelloPanel";
import { useConfirmStore } from "../../stores/confirm";
import ExtensionPanelDialog from "./ExtensionPanelDialog.vue";

const HELLO_ID = "querya.hello-panel";

vi.mock("../../api/extensions", () => ({
  extHostCall: vi.fn(),
  extHostStop: vi.fn(),
  mountExtensionPanel: vi.fn(),
}));

const MOUNTED = {
  sessionId: "hello-1",
  descriptor: SAMPLE_HELLO_PANEL_DESCRIPTOR,
  diagnostics: [] as { path: string; message: string }[],
};

/** Mount closed, like App.vue does; `open()` flips the prop on. */
function dialog() {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(ExtensionPanelDialog, {
    props: { open: false, extensionId: HELLO_ID },
    global: { plugins: [pinia] },
  });
}

async function open(wrapper: ReturnType<typeof dialog>) {
  await wrapper.setProps({ open: true });
  await flushPromises();
}

describe("ExtensionPanelDialog", () => {
  beforeEach(() => {
    vi.mocked(extHostStop).mockReset().mockResolvedValue({ kind: "exited" });
    vi.mocked(extHostCall).mockReset().mockResolvedValue("pong");
    vi.mocked(mountExtensionPanel).mockReset().mockResolvedValue(MOUNTED);
  });

  it("boots the extension and renders the panel descriptor", async () => {
    const wrapper = dialog();
    await open(wrapper);
    expect(mountExtensionPanel).toHaveBeenCalledTimes(1);
    expect(
      wrapper.find("[data-panel-id='querya.hello-panel']").exists(),
    ).toBe(true);
    expect(wrapper.text()).toContain("Hello from SDUI");
  });

  it("surfaces a mount failure in the error state", async () => {
    vi.mocked(mountExtensionPanel).mockRejectedValue(new Error("spawn boom"));
    const wrapper = dialog();
    await open(wrapper);
    const error = wrapper.get("[data-testid='extension-panel-error']");
    expect(error.text()).toContain("spawn boom");
    expect(wrapper.find("[data-testid='sdui-panel']").exists()).toBe(false);
  });

  it("renders the child's stderr tail in the error state (#2301)", async () => {
    const err = new Error("handshake boom") as Error & {
      stderrTail?: string[];
    };
    err.stderrTail = ["first diagnostic line", "second diagnostic line"];
    vi.mocked(mountExtensionPanel).mockRejectedValue(err);
    const wrapper = dialog();
    await open(wrapper);
    const stderr = wrapper.get("[data-testid='extension-panel-stderr']");
    expect(stderr.text()).toContain("first diagnostic line");
    expect(stderr.text()).toContain("second diagnostic line");
    // The error itself still renders.
    expect(wrapper.get("[data-testid='extension-panel-error']").text()).toContain(
      "handshake boom",
    );
  });

  it("no stderr block without a tail (#2301)", async () => {
    vi.mocked(mountExtensionPanel).mockRejectedValue(new Error("spawn boom"));
    const wrapper = dialog();
    await open(wrapper);
    expect(wrapper.find("[data-testid='extension-panel-stderr']").exists()).toBe(
      false,
    );
  });

  it("keys the session per boot generation (#2302)", async () => {
    const wrapper = dialog();
    await open(wrapper);
    expect(mountExtensionPanel).toHaveBeenCalledWith(
      HELLO_ID,
      `${HELLO_ID}-g1`,
      expect.any(Function),
    );
  });

  it("open→close→open shows no stale error (#2302)", async () => {
    // The first boot rejects only AFTER the second boot took over — the
    // U2 race: the stale failure must not surface over the live panel.
    let rejectFirst: (e: Error) => void = () => {};
    const first = new Promise<{ sessionId: string; descriptor: unknown }>(
      (_, reject) => {
        rejectFirst = reject;
      },
    );
    vi.mocked(mountExtensionPanel)
      .mockReturnValueOnce(first as never)
      .mockResolvedValueOnce(MOUNTED);
    const wrapper = dialog();
    await wrapper.setProps({ open: true });
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    rejectFirst(new Error("stale boom"));
    await flushPromises();
    expect(
      wrapper.find("[data-testid='extension-panel-error']").exists(),
    ).toBe(false);
    expect(wrapper.find("[data-panel-id='querya.hello-panel']").exists()).toBe(
      true,
    );
    // The second boot keyed its own session (#2302 per-mount session);
    // the third argument is the #2563 consent hook.
    expect(mountExtensionPanel).toHaveBeenLastCalledWith(
      HELLO_ID,
      `${HELLO_ID}-g2`,
      expect.any(Function),
    );
  });

  it("announces async state and heads the dialog (#2302)", async () => {
    const wrapper = dialog();
    await open(wrapper);
    // The heading semantics survive the p→h2 swap.
    expect(wrapper.find("h2.eyebrow").exists()).toBe(true);

    // The error state is an assertive alert — close and re-open so the
    // failing boot actually runs.
    vi.mocked(mountExtensionPanel).mockRejectedValue(new Error("boom"));
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(
      wrapper.get("[data-testid='extension-panel-error']").attributes("role"),
    ).toBe("alert");

    // The loading status is polite; the action trace announces too.
    const wrapper2 = dialog();
    vi.mocked(mountExtensionPanel).mockReset();
    let resolveMount: (v: typeof MOUNTED) => void = () => {};
    vi.mocked(mountExtensionPanel).mockReturnValue(
      new Promise((resolve) => {
        resolveMount = resolve;
      }),
    );
    await wrapper2.setProps({ open: true });
    const loading = wrapper2.get("[data-testid='extension-panel-loading']");
    expect(loading.attributes("role")).toBe("status");
    expect(loading.attributes("aria-live")).toBe("polite");
    resolveMount(MOUNTED);
    await flushPromises();
    await wrapper2.get("[data-sdui-button='hello.ping']").trigger("click");
    await flushPromises();
    const trace = wrapper2.get("[data-testid='extension-panel-last-action']");
    expect(trace.attributes("role")).toBe("status");
    expect(trace.attributes("aria-live")).toBe("polite");
  });

  it("a boot resolving after unmount collects its session (#2302)", async () => {
    let resolveMount: (v: typeof MOUNTED) => void = () => {};
    vi.mocked(mountExtensionPanel).mockReturnValue(
      new Promise((resolve) => {
        resolveMount = resolve;
      }),
    );
    const wrapper = dialog();
    await wrapper.setProps({ open: true });
    wrapper.unmount();
    resolveMount(MOUNTED);
    await flushPromises();
    // The zombie session went through the SAME stop path as teardown —
    // no lingering child, no write into a dead component.
    expect(extHostStop).toHaveBeenCalledWith(MOUNTED.sessionId);
  });

  it("renders the parser diagnostics as a warning (#2303)", async () => {
    vi.mocked(mountExtensionPanel).mockResolvedValue({
      ...MOUNTED,
      diagnostics: [
        {
          path: "$.children[1].type",
          message: 'unknown "grid" — node skipped',
        },
        {
          path: "$.children[2].variant",
          message: 'unknown "primarry" — falling back to "secondary"',
        },
        { path: "$.children[3].gap", message: 'unknown "huge" — falling back to "md"' },
        { path: "$.children[4].text", message: "required string — node skipped" },
      ],
    });
    const wrapper = dialog();
    await open(wrapper);
    const diag = wrapper.get("[data-testid='extension-panel-diagnostics']");
    expect(diag.text()).toContain('unknown "grid"');
    expect(diag.text()).toContain("+1 more");
    expect(diag.attributes("role")).toBe("status");
  });

  it("round-trips the ping action and traces the reply", async () => {
    const wrapper = dialog();
    await open(wrapper);
    await wrapper.get("[data-sdui-button='hello.ping']").trigger("click");
    await flushPromises();
    expect(extHostCall).toHaveBeenCalledWith("hello-1", "system.ping");
    expect(
      wrapper.get("[data-testid='extension-panel-last-action']").text(),
    ).toBe('system.ping → "pong"');
  });

  it("closes on dismiss, Escape and the Close button", async () => {
    const wrapper = dialog();
    await open(wrapper);
    await wrapper.get("[data-sdui-button='hello.dismiss']").trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);

    // Escape lives on a window listener, not the overlay element.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(wrapper.emitted("close")).toHaveLength(2);

    const closeBtn = wrapper
      .findAll("button")
      .find((b) => b.text() === "Close");
    await closeBtn!.trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(3);
  });

  it("tears the session down when the dialog closes and on unmount", async () => {
    const wrapper = dialog();
    await open(wrapper);
    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(extHostStop).toHaveBeenCalledWith("hello-1");
    await wrapper.unmount();
    await flushPromises();
    // teardown guards on a null sessionId — no second stop for the same one.
    expect(extHostStop).toHaveBeenCalledTimes(1);
  });

  it("stops the session that mounted after a mid-boot close (C125)", async () => {
    let resolveMount: ((value: typeof MOUNTED) => void) | undefined;
    vi.mocked(mountExtensionPanel).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMount = resolve as (value: typeof MOUNTED) => void;
        }),
    );
    const wrapper = dialog();
    await wrapper.setProps({ open: true });
    await wrapper.setProps({ open: false });
    resolveMount?.(MOUNTED);
    await flushPromises();
    expect(extHostStop).toHaveBeenCalledWith("hello-1");
  });

  it("re-entrant boots settle on the last session", async () => {
    const gates: Array<(value: typeof MOUNTED) => void> = [];
    vi.mocked(mountExtensionPanel).mockImplementation(
      () =>
        new Promise((resolve) => {
          gates.push(resolve as (value: typeof MOUNTED) => void);
        }),
    );
    const wrapper = dialog();
    await wrapper.setProps({ open: true });
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    gates[0]?.({
      sessionId: "boot-a",
      descriptor: SAMPLE_HELLO_PANEL_DESCRIPTOR,
      diagnostics: [],
    });
    gates[1]?.({
      sessionId: "boot-b",
      descriptor: SAMPLE_HELLO_PANEL_DESCRIPTOR,
      diagnostics: [],
    });
    await flushPromises();
    expect(
      wrapper.find("[data-panel-id='querya.hello-panel']").exists(),
    ).toBe(true);
    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(extHostStop).toHaveBeenCalledWith("boot-b");
  });
  it("hands the mount a consent hook the dialog settles (#2563)", async () => {
    // The hook is the shared confirm dialog's request (#2104 family):
    // the mount calls it ONLY when the Rust gate is pending, and the
    // dialog's answer settles it (approve → true, cancel → false).
    const wrapper = dialog();
    await open(wrapper);
    const [, , onConsent] = vi.mocked(mountExtensionPanel).mock.calls[0]!;
    expect(onConsent).toBeTypeOf("function");
    const ask = onConsent!;

    // Approve path: the confirm store's request settles true.
    const approved = ask();
    const request = useConfirmStore().request;
    expect(request?.title).toContain("Run without OS sandbox");
    request?.resolve(true);
    await expect(approved).resolves.toBe(true);

    // Cancel path: the same request settles false.
    const denied = ask();
    const second = useConfirmStore().request;
    second?.resolve(false);
    await expect(denied).resolves.toBe(false);
  });
});
