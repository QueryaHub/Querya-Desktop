import { defineStore } from "pinia";
import { ref } from "vue";

/**
 * The shared confirm dialog (#2104) — the Flutter modal parity for the
 * destructive-run confirm and the dirty-tab-close guard (both were
 * `window.confirm`, which blocks the window and renders outside the theme).
 *
 * A request carries the resolver; the dialog (mounted once in App.vue)
 * settles it. A second `confirm()` while one is pending settles the first
 * as cancelled, so no promise hangs.
 */
export type ConfirmRequest = {
  title: string;
  message: string;
  /** Monospace preview under the message — the SQL a destructive run executes. */
  preview?: string | null;
  confirmLabel: string;
  cancelLabel?: string;
  resolve: (ok: boolean) => void;
};

export type ConfirmOptions = Omit<ConfirmRequest, "resolve">;

export const useConfirmStore = defineStore("confirm", () => {
  const request = ref<ConfirmRequest | null>(null);

  function confirm(opts: ConfirmOptions): Promise<boolean> {
    request.value?.resolve(false);
    return new Promise((resolve) => {
      request.value = { ...opts, resolve };
    });
  }

  function settle(ok: boolean) {
    const pending = request.value;
    request.value = null;
    pending?.resolve(ok);
  }

  return { request, confirm, settle };
});
