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

/* ── #2696: the central Escape stack ─────────────────────────────────
 * Every trap that closes on Escape registers here while it is open; one
 * press walks the stack topmost-first and the first NON-SUSPENDED entry
 * owns it — nested dialogs (Theme Studio over Preferences, the App-level
 * Clear confirm over SqlQueryHistory) close one layer per press instead
 * of every listener cascading. The listener is shared (added while the
 * stack is non-empty) and runs in capture phase, matching the window
 * listeners it replaces. */
type TrapEntry = { suspended: () => boolean; escape: () => void };
const escapeStack: TrapEntry[] = [];
let escapeListenerLive = false;

function onEscapeKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  for (let i = escapeStack.length - 1; i >= 0; i--) {
    const entry = escapeStack[i]!;
    if (entry.suspended()) continue;
    event.preventDefault();
    entry.escape();
    return;
  }
}

function pushEscapeEntry(entry: TrapEntry) {
  escapeStack.push(entry);
  if (!escapeListenerLive) {
    window.addEventListener("keydown", onEscapeKeydown, true);
    escapeListenerLive = true;
  }
}

function popEscapeEntry(entry: TrapEntry) {
  const at = escapeStack.indexOf(entry);
  if (at !== -1) escapeStack.splice(at, 1);
  if (escapeStack.length === 0 && escapeListenerLive) {
    window.removeEventListener("keydown", onEscapeKeydown, true);
    escapeListenerLive = false;
  }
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
 * from the overlay on top and the re-entry would land on items[0]. The
 * same suspension skips the entry on the Escape stack (#2696).
 *
 * `onEscape` (#2696) registers the trap's Escape close on the central
 * stack — pass it instead of a per-component window listener; the stack
 * guarantees one press pops the topmost non-suspended overlay.
 */
export function useFocusTrap(
  isOpen: () => boolean,
  overlayRef: Ref<HTMLElement | null>,
  isSuspended?: () => boolean,
  onEscape?: () => void,
) {
  let previous: HTMLElement | null = null;
  let trapped = false;

  const escapeEntry: TrapEntry = {
    suspended: () => isSuspended?.() === true,
    escape: () => onEscape?.(),
  };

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
        if (onEscape) pushEscapeEntry(escapeEntry);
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
        if (onEscape) popEscapeEntry(escapeEntry);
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
    if (onEscape) popEscapeEntry(escapeEntry);
  });
}