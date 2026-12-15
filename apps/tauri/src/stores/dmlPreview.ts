import { defineStore } from "pinia";
import { ref } from "vue";
import type { StagingPreview } from "../api/staging";

/**
 * The DML preview dialog's request store (#2087) — the confirm-store
 * pattern: a request carries the plan, the apply callback and the
 * resolver; the dialog (mounted once in App.vue) settles it.
 *
 * `runApply` returns the apply failure's copy or `null` on success — a
 * failure keeps the dialog OPEN with `error` set (the buffer keeps its
 * edits), a success settles the request true. A second `open()` while one
 * is pending settles the first as cancelled, so no promise hangs.
 */
export type DmlPreviewRequest = {
  /** Monotonic per request — App.vue keys the dialog on it (#2104 pattern:
   * a request that REPLACES a pending one still remounts the dialog). */
  id: number;
  plan: StagingPreview;
  /** The last apply's failure, shown inside the dialog while it stays open. */
  error: string | null;
  applying: boolean;
  resolve: (ok: boolean) => void;
  runApply: (script: string) => Promise<string | null>;
};

let requestSeq = 0;

export const useDmlPreviewStore = defineStore("dmlPreview", () => {
  const request = ref<DmlPreviewRequest | null>(null);

  function open(
    plan: StagingPreview,
    runApply: (script: string) => Promise<string | null>,
  ): Promise<boolean> {
    request.value?.resolve(false);
    return new Promise((resolve) => {
      requestSeq += 1;
      request.value = {
        id: requestSeq,
        plan,
        error: null,
        applying: false,
        resolve,
        runApply,
      };
    });
  }

  /** The dialog's Apply — runs the apply callback against the edited script. */
  async function confirm(script: string) {
    const req = request.value;
    if (!req || req.applying) return;
    req.applying = true;
    req.error = null;
    const err = await req.runApply(script);
    req.applying = false;
    if (err != null) {
      // The dialog stays open with the error — the buffer keeps its edits.
      req.error = err;
      return;
    }
    // #2538: Cancel may have settled (or replaced) the request while this
    // apply was running — a stale continuation must not settle the new one.
    if (request.value === req) settle(true);
  }

  function settle(ok: boolean) {
    const pending = request.value;
    request.value = null;
    pending?.resolve(ok);
  }

  return { request, open, confirm, settle };
});