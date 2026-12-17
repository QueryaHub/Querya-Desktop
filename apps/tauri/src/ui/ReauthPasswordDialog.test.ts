//! #2732: the re-auth password prompt — Жучка's «не могу ввести пароль»
//! report made the dialog the issue's headline surface, so its typing
//! contract gets a test of its own: the field accepts input, an empty
//! submit explains instead of emitting, and Escape/Cancel close it.
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import ReauthPasswordDialog from "./ReauthPasswordDialog.vue";

/** Every mounted instance — unmounted in afterEach so a leaked window
 * keydown listener (the dialog's Escape trap) cannot answer a later
 * test's dispatch. */
const mounted: VueWrapper[] = [];

async function mountDialog(credential?: "db" | "ssh") {
  const wrapper = mount(ReauthPasswordDialog, {
    // The real app mounts the dialog closed and flips `open` when the
    // rejection lands — the same path exercises the open-watch focus.
    props: { open: false, connectionName: "querya", credential },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await wrapper.setProps({ open: true });
  await flushPromises();
  return wrapper;
}

describe("ReauthPasswordDialog (#2732)", () => {
  afterEach(() => {
    while (mounted.length) mounted.pop()!.unmount();
    document.body.innerHTML = "";
  });

  it("opens focused and types a password into the field", async () => {
    const wrapper = await mountDialog();
    await flushPromises();
    const input = wrapper.get<HTMLInputElement>("input[type='password']");
    expect(document.activeElement).toBe(input.element);

    // The report's symptom was «can't enter» — prove the field takes
    // input and the model follows (v-model binding, not a dead box).
    await input.setValue("secret-pw");
    expect(input.element.value).toBe("secret-pw");
  });

  it("submits the typed password and closes", async () => {
    const wrapper = await mountDialog();
    await flushPromises();
    await wrapper.get("input[type='password']").setValue("secret-pw");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("submit")).toEqual([["secret-pw"]]);
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("blocks an empty submit with an inline error, without closing", async () => {
    const wrapper = await mountDialog();
    await flushPromises();
    await wrapper.get("form").trigger("submit");
    expect(wrapper.text()).toContain("Enter the password");
    expect(wrapper.emitted("submit")).toBeUndefined();
    expect(wrapper.emitted("close")).toBeUndefined();
  });

  it("names the rejected credential — db password vs SSH secret", async () => {
    const db = await mountDialog();
    expect(db.text()).toContain("rejected the saved password");
    expect(db.text()).toContain("Password");

    const ssh = await mountDialog("ssh");
    expect(ssh.text()).toContain("rejected the saved SSH secret");
    expect(ssh.get("label span").text()).toBe("SSH secret");
  });

  it("closes on Cancel and on a window-level Escape", async () => {
    const wrapper = await mountDialog();
    await flushPromises();
    await wrapper.findAll("button").find((b) => b.text() === "Cancel")!.trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);

    const second = await mountDialog();
    await flushPromises();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(second.emitted("close")).toHaveLength(1);
  });
});