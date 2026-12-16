//! #2543: the focus trap leaves Ctrl/Cmd+Tab to the workspace (a dialog
//! must not yank focus on the tab-switch chord) and publishes how many
//! traps are open so window-level hotkeys can gate on the dialog stack.
import { mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import { useFocusTrap, anyTrapOpen } from "./useFocusTrap";

// jsdom has no layout — getClientRects() is always [], which would make
// every trap see zero focusables and no-op.
Element.prototype.getClientRects = function getClientRects() {
  return [{ x: 0, y: 0, left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }] as unknown as DOMRectList;
} as typeof Element.prototype.getClientRects;

const Harness = defineComponent({
  props: { open: Boolean },
  setup(props) {
    const overlayRef = ref<HTMLElement | null>(null);
    useFocusTrap(() => props.open, overlayRef);
    return () =>
      h("div", [
        h("div", { ref: overlayRef, class: "overlay" }, [
          h("button", { class: "first" }, "first"),
          h("button", { class: "last" }, "last"),
        ]),
      ]);
  },
});

function press(key: string, mods: { ctrlKey?: boolean } = {}) {
  const ev = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...mods,
  });
  window.dispatchEvent(ev);
  return ev;
}

describe("useFocusTrap (#2543)", () => {
  let wrapper: VueWrapper | undefined;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    document.body.innerHTML = "";
  });

  it("counts open traps for window-level hotkey gates", async () => {
    expect(anyTrapOpen()).toBe(false);
    wrapper = mount(Harness, { props: { open: false }, attachTo: document.body });
    expect(anyTrapOpen()).toBe(false);
    await wrapper.setProps({ open: true });
    expect(anyTrapOpen()).toBe(true);
    await wrapper.setProps({ open: false });
    expect(anyTrapOpen()).toBe(false);
  });

  it("drops the count when a still-open trap unmounts", async () => {
    wrapper = mount(Harness, { props: { open: true }, attachTo: document.body });
    expect(anyTrapOpen()).toBe(true);
    wrapper.unmount();
    wrapper = undefined;
    expect(anyTrapOpen()).toBe(false);
  });

  it("restores focus to the opener on close (return-focus)", async () => {
    // #2632: the trap half of the esc/return-focus contract — Escape lives
    // in each dialog, but the focus restore belongs to the trap.
    const opener = document.createElement("button");
    opener.className = "opener";
    document.body.appendChild(opener);
    opener.focus();

    wrapper = mount(Harness, { props: { open: false }, attachTo: document.body });
    await wrapper.setProps({ open: true });
    await nextTick(); // the trap focuses its first item
    expect(
      (document.activeElement as HTMLElement | null)?.closest(".overlay"),
    ).not.toBeNull();

    await wrapper.setProps({ open: false });
    await nextTick();
    expect(document.activeElement).toBe(opener);
  });

  it("Ctrl+Tab passes through — a plain Tab still traps", async () => {
    wrapper = mount(Harness, { props: { open: true }, attachTo: document.body });
    await nextTick(); // the trap focuses its first item
    // Drift focus out of the overlay, as a stray click would.
    (document.activeElement as HTMLElement | null)?.blur();
    document.body.focus();

    const chord = press("Tab", { ctrlKey: true });
    expect(chord.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(document.body);

    const plain = press("Tab");
    expect(plain.defaultPrevented).toBe(true);
    expect(
      document.activeElement?.closest(".overlay") !== null ||
        document.activeElement?.classList.contains("first"),
    ).toBe(true);
  });
});