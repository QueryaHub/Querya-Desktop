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
  /** Monotonic per request — App.vue keys the dialog on it, so a request
   *  that REPLACES a pending one (same `open` boolean, no transition)
   *  still remounts and re-arms the dialog's hold timer. */
  id: number;
  title: string;
  message: string;
  /** Monospace preview under the message — the SQL a destructive run executes. */
  preview?: string | null;
  confirmLabel: string;
  cancelLabel?: string;
  /** #2467: seconds the accept button stays armed before firing — the
   *  destructive-run confirm keeps the spec's 3s hold, the dirty-tab
   *  close guard passes 0 so «Discard & close» is instant. Default 3. */
  holdSeconds?: number;
  resolve: (ok: boolean) => void;
};

export type ConfirmOptions = Omit<ConfirmRequest, "resolve" | "id">;

/** #2104 review: the id counter is module-level — request identity must
 * survive a store re-creation only insofar as it never repeats within a
 * dialog's lifetime; a monotonic seq is the cheapest key. */
let requestSeq = 0;

export const useConfirmStore = defineStore("confirm", () => {
  const request = ref<ConfirmRequest | null>(null);

  function confirm(opts: ConfirmOptions): Promise<boolean> {
    request.value?.resolve(false);
    return new Promise((resolve) => {
      requestSeq += 1;
      request.value = { ...opts, id: requestSeq, resolve };
    });
  }

  function settle(ok: boolean) {
    const pending = request.value;
    request.value = null;
    pending?.resolve(ok);
  }

  return { request, confirm, settle };
});
