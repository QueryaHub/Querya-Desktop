//! #2628 perf review — the probe entry: the REAL App.vue mounted in a real
//! browser over the dogfood backend (fixtures.json), plus the measurement
//! surface the gate #2617 ran through CDP: an rAF-delta frame recorder, a
//! long-task observer, and scenario hooks (connect / expand tree / switch
//! collections / glass states).
//!
//! Build: `QUERYA_PROBE=1 VITE_GLASS_SPIKE=1 pnpm build` → dist/probe/.
import { createApp } from "vue";
import { createPinia } from "pinia";
import App from "../src/App.vue";
import "../src/styles/icons.css";
import "../src/styles/base.css";
import { initTheme } from "../src/theme/queryaTheme";
import { applyPlatformDataset } from "../src/ui/platform";
import { glassSettings } from "@bitoflab/liquid-glass-core";
import { createDogfoodBackend } from "./dogfoodBackend";
import { useConnectionsStore } from "../src/stores/connections";
import { useObjectTreeStore } from "../src/stores/objectTree";
import { useShellNavStore } from "../src/stores/shellNav";

/* ------------------------------------------------------------------ */
/* Tauri runtime shim — the same window contract the webview injects. */
/* ------------------------------------------------------------------ */

const backend = createDogfoodBackend();
const callbacks = new Map<unknown, string>();

(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (cmd: string, args?: Record<string, unknown>) =>
    backend.invoke(cmd, args ?? {}),
  transformCallback: (callback: unknown, _once?: boolean) => {
    callbacks.set(callback, String(callbacks.size + 1));
    return callbacks.get(callback)!;
  },
};
(window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ =
  {
    unregisterListener: () => undefined,
    registerListener: () => undefined,
  };

/* ------------------------------------------------------------------ */
/* Frame recorder — rAF deltas + long tasks (the gate #2617 probe).   */
/* ------------------------------------------------------------------ */

type FrameStats = {
  frames: number;
  fps: number;
  p50: number;
  p95: number;
  max: number;
  /** Frames over 1.5× the 8.3 ms 120 Hz budget — the drop signal. */
  over12: number;
  /** Frames over 16.6 ms — a full 60 Hz period missed. */
  over16: number;
  longTasks: number;
  longTaskMs: number;
};

const deltas: number[] = [];
const longTasks: number[] = [];
let recording = false;
let lastTs = 0;
let rafId = 0;
let bootTs = 0;
let workloadRaf = 0;

function tick(ts: number) {
  if (lastTs !== 0) deltas.push(ts - lastTs);
  lastTs = ts;
  if (recording || deltas.length < 100000) rafId = requestAnimationFrame(tick);
}
rafId = requestAnimationFrame(tick);

try {
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) longTasks.push(entry.duration);
  }).observe({ entryTypes: ["longtask"] });
} catch {
  /* longtask unsupported — the rAF numbers stand alone */
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.round(q * (sorted.length - 1))),
  );
  return sorted[idx]!;
}

function stats(since: number): FrameStats {
  const slice = deltas.slice(since).filter((d) => d > 0);
  const sorted = [...slice].sort((a, b) => a - b);
  const p50 = quantile(sorted, 0.5);
  return {
    frames: slice.length,
    fps: slice.length > 1 ? 1000 / (slice.reduce((a, b) => a + b, 0) / slice.length) : 0,
    p50,
    p95: quantile(sorted, 0.95),
    max: sorted.length ? sorted[sorted.length - 1]! : 0,
    over12: slice.filter((d) => d > 12.5).length,
    over16: slice.filter((d) => d > 16.6).length,
    longTasks: longTasks.length,
    longTaskMs: longTasks.reduce((a, b) => a + b, 0),
  };
}

/* ------------------------------------------------------------------ */
/* Mount.                                                              */
/* ------------------------------------------------------------------ */

applyPlatformDataset("linux");
initTheme();
const pinia = createPinia();
const app = createApp(App);
app.use(pinia);
// The root instance proxy reads App.vue's setupState — the spike dialog
// rides the palette's `glass.spike` command, and `commands` is the only
// handle to it from outside <script setup>.
const root = app.mount("#app") as unknown as {
  commands?: { id: string; run: () => void }[];
};

const connections = useConnectionsStore(pinia);
const tree = useObjectTreeStore(pinia);
const nav = useShellNavStore(pinia);

/** flushPromises-equivalent: let every microtask + render round land. */
async function settle(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
  }
}

async function waitFor(cond: () => boolean, what: string, ms = 8000) {
  const deadline = performance.now() + ms;
  for (;;) {
    await settle(1);
    if (cond()) return;
    if (performance.now() > deadline) throw new Error(`probe: timeout — ${what}`);
  }
}

/* ------------------------------------------------------------------ */
/* Scenario hooks — window.__probe.*                                     */
/* ------------------------------------------------------------------ */

const probe = {
  backend,
  /** Resolves once the 5 saved rows hydrated. */
  async ready(): Promise<string[]> {
    await waitFor(
      () => document.querySelectorAll('[data-testid="connection-row"]').length >= 5,
      "the sidebar to hydrate the 5 saved connections",
    );
    await settle();
    return connections.items.map((c) => `${c.driver}:${c.name}`);
  },

  /** Select + connect every saved row (ensureConnected per driver). */
  async connectAll(): Promise<string[]> {
    const out: string[] = [];
    for (const conn of connections.items) {
      await connections.select(conn.id);
      await waitFor(() => {
        const live = connections.byId.get(conn.id);
        return live?.connected === true;
      }, `the ${conn.name} row to connect`);
      out.push(`${conn.driver}:${conn.name}`);
      await settle();
    }
    return out;
  },

  /** Expand one connection's tree root, then every expandable node down.
   * ENSURES the row open — connect already expanded the selected rows, and
   * toggleExpanded would shut those back up. */
  async expandTree(connId: string): Promise<number> {
    if (!nav.isExpanded(connId)) nav.toggleExpanded(connId);
    await waitFor(
      () => (tree.peek(connId)?.roots.length ?? 0) > 0,
      "the tree roots to load",
    );
    let expanded = 1;
    // Breadth-first: expand every loaded node that reports children.
    let frontier = tree.peek(connId)!.roots;
    while (frontier.length > 0) {
      const next: typeof frontier = [];
      for (const node of frontier) {
        if (!node.expandable) continue;
        await tree.expandNode(connId, node);
        expanded++;
        if (node.children.s === "loaded") next.push(...node.children.items);
      }
      frontier = next;
      await settle(1);
    }
    return expanded;
  },

  async collapseTree(connId: string): Promise<void> {
    for (const node of tree.peek(connId)?.roots ?? []) {
      node.expanded = false;
      node.children = { s: "idle" };
    }
    nav.toggleExpanded(connId);
    await settle();
  },

  /** Scroll the sidebar list for `ms` milliseconds. */
  async scrollSidebar(ms: number): Promise<number> {
    const list = document.querySelector<HTMLElement>(
      '[data-testid="connections-list"]',
    );
    if (!list) throw new Error("probe: no connections list");
    let frames = 0;
    const t0 = performance.now();
    list.scrollTop = 0;
    while (performance.now() - t0 < ms) {
      list.scrollTop = (list.scrollTop + 7) % Math.max(1, list.scrollHeight);
      frames++;
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    }
    return frames;
  },

  /** Open the glass spike dialog (VITE_GLASS_SPIKE=1 builds). */
  openSpike(): boolean {
    const spike = root.commands?.find((c) => c.id === "glass.spike");
    if (!spike) return false;
    spike.run();
    return true;
  },
  closeSpike(): void {
    // The focus trap closes the dialog on Escape — the same key the
    // spike's own close button emits through.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  },

  /** frost through the single sink (#2593 review). */
  setFrost(value: number): number {
    glassSettings.frost = value;
    return glassSettings.frost;
  },

  /** The WebGL2 lens off → the package's CSS backdrop-filter fallback. */
  setLens(enabled: boolean): void {
    const proto = HTMLCanvasElement.prototype as unknown as {
      getContext: (kind: string) => unknown;
    };
    if (!probe._origGetContext) probe._origGetContext = proto.getContext;
    if (enabled) {
      proto.getContext = probe._origGetContext;
    } else {
      proto.getContext = function patched(this: HTMLCanvasElement, kind: string) {
        if (kind === "webgl2") return null;
        return probe._origGetContext!.call(this, kind as "2d");
      };
    }
    // bitoflab probes support once at surface creation — remount the spike
    // to re-run the decision (the driver recreates the dialog per state).
  },
  _origGetContext: null as null | ((kind: string) => unknown),

  /** The gate #2617's oscillating workload: the glass surface AND its
   * refraction backdrop move every frame — the lens re-renders and the
   * backdrop re-rasters, so the three states measure real cost. */
  workload(on: boolean): void {
    if (on && workloadRaf === 0) {
      const t0 = performance.now();
      const tick = () => {
        const dx = Math.sin((performance.now() - t0) / 380) * 6;
        for (const el of document.querySelectorAll<HTMLElement>(
          ".spike-surface, .spike-row",
        )) {
          el.style.transform = `translate3d(${dx.toFixed(2)}px, ${(dx / 2).toFixed(2)}px, 0)`;
        }
        workloadRaf = requestAnimationFrame(tick);
      };
      workloadRaf = requestAnimationFrame(tick);
    } else if (!on && workloadRaf !== 0) {
      cancelAnimationFrame(workloadRaf);
      workloadRaf = 0;
      for (const el of document.querySelectorAll<HTMLElement>(
        ".spike-surface, .spike-row",
      )) {
        el.style.transform = "";
      }
    }
  },

  frameStats: (sinceIndex: number) => stats(sinceIndex),
  frameCount: () => deltas.length,
  resetLongTasks: () => {
    longTasks.length = 0;
  },
  heap: () => ({
    used: (performance as unknown as { memory?: { usedJSHeapSize: number } })
      .memory?.usedJSHeapSize ?? 0,
    nodes: document.getElementsByTagName("*").length,
  }),
  unhandled: () => backend.unhandled,
  /** The frame-delta timeline — the driver charts it. */
  timeline: (from = 0, to = deltas.length) => deltas.slice(from, to),
  longTaskList: () => longTasks,
  stores: { connections, tree, nav },
  bootMs: () => bootTs,
};

(window as unknown as Record<string, unknown>).__probe = probe;
bootTs = performance.now();

export { probe, deltas, longTasks };