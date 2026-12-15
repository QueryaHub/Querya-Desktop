//! #2552: the DML preview dialog's Copy-SQL catch — the ConfirmDialog/
//! DdlDialog parity (#2471/#2533) for the voice on a denied clipboard.
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, vi } from "vitest";
import { useShellStatusStore } from "../stores/shellStatus";
import type { StagingPreview } from "../api/staging";
import DmlPreviewDialog from "./DmlPreviewDialog.vue";

const PLAN: StagingPreview = {
  dialect: "postgres",
  tableName: "users",
  schema: "public",
  statements: [
    {
      mutationType: "update",
      sql: "UPDATE users SET name = 'x'",
      description: "Update 1 row",
    },
  ],
  hasPrimaryKey: true,
  transactionSql: "BEGIN;\nUPDATE users SET name = 'x';\nCOMMIT;",
};

function mountDialog() {
  return mount(DmlPreviewDialog, {
    props: { open: true, plan: PLAN, error: null, applying: false },
    attachTo: document.body,
  });
}

/// #2552: a denied clipboard permission is a named voice, not an
/// unhandled rejection over a dead Copy button.
describe("DmlPreviewDialog clipboard catch (#2552)", () => {
  it("a clipboard rejection names the voice and keeps the dialog open", async () => {
    setActivePinia(createPinia());
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const wrapper = mountDialog();
    const copy = wrapper.get("[data-testid='dml-preview-copy']");
    await copy.trigger("click");
    await flushPromises();
    // The Copy button stays alive — no "Copied" indicator, dialog open.
    expect(copy.text()).toBe("Copy SQL");
    expect(wrapper.find("[data-testid='dml-preview-dialog']").exists()).toBe(
      true,
    );
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
  });
});