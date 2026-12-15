import { nextTick, onUnmounted, ref, watch, type Ref } from "vue";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function focusablesIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.getClientRects().length > 0,
  );
}

/** #2543: how many traps are open right now — every overlay/palette/
 * switcher registers through useFocusTrap, so window-level hotkeys gate on
 * this single registry instead of re-enumerating the dialog stack (the
 * keyboard-ownership rule of App.vue's #2466 gate, which reads the same
 * counter and can never disagree). A `ref` so consumers' computeds stay
 * reactive. */
const openTraps = ref(0);

export function anyTrapOpen() {
  return openTraps.value > 0;
}

/**
 * Traps Tab focus inside an overlay while it is open and restores focus to
 * the element that opened it on close (#2138).
 *
 * The Tab listener runs on `window`, so the trap still catches keystrokes
 * after focus drifted to `body`. Call from every dialog/palette/switcher:
 * `useFocusTrap(() => props.open, overlayRef)` with the overlay root bound
 * via `ref="overlayRef"`.
 *
 * `isSuspended` (#2390) hands Tab ownership to an overlay mounted OVER this
 * one WITHOUT deactivating the trap: the window listener stays registered,
 * the Tab handler no-ops, and `previous` / the focus bookkeeping survive —
 * only a real close (isOpen false) restores focus. Gating `isOpen` itself
 * would fire the close branch on obscure: the restore would steal focus
 * from the overlay on top and the re-entry would land on items[0].
 */
export function useFocusTrap(
  isOpen: () => boolean,
  overlayRef: Ref<HTMLElement | null>,
  isSuspended?: () => boolean,
) {
  let previous: HTMLElement | null = null;
  let trapped = false;

  function onKeydown(event: KeyboardEvent) {
    // #2543: Ctrl/Cmd+Tab belongs to the workspace tab cycling, not the
    // trap — a dialog must not yank focus on the tab-switch chord.
    if (event.key !== "Tab" || event.ctrlKey || event.metaKey) return;
    if (!isOpen()) return;
    if (isSuspended?.() === true) return;
    const root = overlayRef.value;
    if (!root) return;
    const items = focusablesIn(root);
    if (items.length === 0) return;
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    const active = document.activeElement;
    const inside = active instanceof HTMLElement && root.contains(active);
    if (!inside) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  watch(
    isOpen,
    (open) => {
      if (open) {
        previous =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        trapped = true;
        openTraps.value += 1;
        window.addEventListener("keydown", onKeydown);
        void nextTick(() => {
          const root = overlayRef.value;
          if (!root) return;
          const items = focusablesIn(root);
          const target = items[0] as HTMLElement | undefined;
          (target ?? root).focus();
        });
      } else {
        if (trapped) {
          trapped = false;
          openTraps.value -= 1;
        }
        window.removeEventListener("keydown", onKeydown);
        const target = previous;
        previous = null;
        target?.focus();
      }
    },
    { immediate: true },
  );

  // C126: a trap whose host dialog unmounts must not keep its Tab
  // handler alive on the window.
  onUnmounted(() => {
    if (trapped) {
      trapped = false;
      openTraps.value -= 1;
    }
    window.removeEventListener("keydown", onKeydown);
  });
}