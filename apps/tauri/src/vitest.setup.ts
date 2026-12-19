//! jsdom polyfills every test file needs — vitest setupFiles run inside each
//! file's environment, so the stubs exist before any component mounts and
//! still cover async watcher flushes that land after the test body ends.
//! #2612: @bitoflab/liquid-glass constructs IntersectionObserver and
//! ResizeObserver unconditionally (liquid-glass-core.js:587-589); jsdom has
//! neither, and ConnectionHome mounts HomeTabStrip (and its glass) through
//! defineAsyncComponent, so the ReferenceError surfaced as an unhandled error
//! in ConnectionHome.test.ts. The per-file stubs in TabStrip.test.ts & co.
//! and the harness's own copies skip once these are in place.
//! ResizeObserver is functional (fires once per observe, like the e2e
//! harness copy): glide's InfiniteScroller gates its canvas on a measured
//! size, so a never-firing stub would render no grid.
// #2704 m9: the stub FIRES once per observe (isIntersecting true, the
// lens's ready-to-paint path) — the e2e harness copy matches; a
// never-firing stub left the IO-gated paths untested.
if (typeof globalThis.IntersectionObserver !== "function") {
  (globalThis as Record<string, unknown>).IntersectionObserver = class {
    callback: (entries: unknown[], observer: unknown) => void;
    constructor(callback: (entries: unknown[], observer: unknown) => void) {
      this.callback = callback;
    }
    observe(target: unknown) {
      const rect = {
        width: 640,
        height: 480,
        top: 0,
        left: 0,
        right: 640,
        bottom: 480,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
      queueMicrotask(() =>
        this.callback(
          [
            {
              target,
              isIntersecting: true,
              intersectionRatio: 1,
              boundingClientRect: rect,
              intersectionRect: rect,
              rootBounds: null,
              time: 0,
            },
          ],
          this,
        ),
      );
    }
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
}
// Vue Flow's updateNodeDimensions reads the viewport transform through
// DOMMatrixReadOnly (jsdom ships none) — the functional ResizeObserver above
// makes that path run, so every file needs the stub (same shape as the
// ErdCanvasEditor.test.ts copy; the zoom extraction is all tests need).
if (typeof globalThis.DOMMatrixReadOnly !== "function") {
  (globalThis as Record<string, unknown>).DOMMatrixReadOnly = class {
    m22 = 1;
    constructor(transform?: string) {
      const m = /scale\(([-\d.]+)\)/.exec(transform ?? "");
      if (m) this.m22 = Number(m[1]);
    }
  };
}
if (typeof globalThis.ResizeObserver !== "function") {
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    callback: (entries: unknown[], observer: unknown) => void;
    constructor(callback: (entries: unknown[], observer: unknown) => void) {
      this.callback = callback;
    }
    observe(target: unknown) {
      const rect = {
        width: 640,
        height: 480,
        top: 0,
        left: 0,
        right: 640,
        bottom: 480,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
      queueMicrotask(() =>
        this.callback(
          [
            {
              target,
              contentRect: rect,
              borderBoxSize: [{ inlineSize: 640, blockSize: 480 }],
              contentBoxSize: [{ inlineSize: 640, blockSize: 480 }],
              intersectionRatio: 1,
            },
          ],
          this,
        ),
      );
    }
    unobserve() {}
    disconnect() {}
  };
}
// jsdom lacks element scrolling — glide's focus paths and liquid-glass's
// scroll-restore RO hook call Element.scrollTo/scrollBy/scrollIntoView. The
// throw matters beyond the missing call: it lands inside Vue's
// flushPostFlushCbs (no try/finally), which strands activePostFlushCbs
// non-null — every later setRef job (id -1) is then spliced into the
// stranded list and lost, so a subsequent VTU mount returns vm === null.
// The e2e harness patches the same three for its own window.
for (const fn of ["scrollTo", "scrollBy", "scrollIntoView"] as const) {
  if (
    typeof globalThis.Element !== "undefined" &&
    typeof (globalThis.Element.prototype as unknown as Record<
      string,
      unknown
    >)[fn] !== "function"
  ) {
    (globalThis.Element.prototype as unknown as Record<string, unknown>)[fn] =
      () => undefined;
  }
}
