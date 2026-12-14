//! #2104: the shared confirm store — the request carries a resolver the
//! dialog settles; a second confirm() cancels the first and re-keys the
//! request (the dialog's hold timer re-arms on the new key).
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { useConfirmStore } from "./confirm";

const opts = (title: string) => ({ title, message: "m", confirmLabel: "ok" });

describe("confirm store (#2104)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("settle resolves the pending request and clears it", async () => {
    const dlg = useConfirmStore();
    const p = dlg.confirm(opts("t"));
    expect(dlg.request).not.toBeNull();
    dlg.settle(true);
    expect(await p).toBe(true);
    expect(dlg.request).toBeNull();
  });

  it("a second confirm settles the first as cancelled and re-keys", async () => {
    const dlg = useConfirmStore();
    const p1 = dlg.confirm(opts("t1"));
    const id1 = dlg.request?.id;
    const p2 = dlg.confirm(opts("t2"));

    expect(await p1).toBe(false);
    expect(dlg.request?.id).not.toBe(id1);
    expect(dlg.request?.title).toBe("t2");

    dlg.settle(true);
    expect(await p2).toBe(true);
    expect(dlg.request).toBeNull();
  });
});
