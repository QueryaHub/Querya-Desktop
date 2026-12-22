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
import { useQueryResultStore } from "../src/stores/queryResult";
import { useShellNavStore } from "../src/stores/shellNav";
import { useGridFilterStore } from "../src/stores/gridFilter";
import ResultGrid from "../src/ui/ResultGrid.vue";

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
let lastTs = 0;
let bootTs = 0;
let workloadRaf = 0;
let gridApp: ReturnType<typeof createApp> | null = null;
let gridHost: HTMLElement | null = null;

function tick(ts: number) {
  if (lastTs !== 0) deltas.push(ts - lastTs);
  lastTs = ts;
  // #2704 m4: the 100k cap keeps the array bounded, but the rAF loop
  // STAYED alive — before, one long session froze the recorder at the cap
  // and every later phase measured frames: 0. Keep the loop running; the
  // array is capped in place (drop the oldest delta past 100k).
  if (deltas.length > 100000) deltas.shift();
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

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

// #2643: the kit memoizes the lens decision on the FIRST webgl2 probe
// (liquid-glass-core caches the program bundle), and the boot surfaces
// probe before any driver hook runs — so the CSS-fallback state needs the
// patch in place at module init: `?nolens=1` in the URL patches
// getContext before the first surface mounts. The driver navigates with
// the query param per state (probe.setLens stays for the dev-server rigs
// that patch before their first surface). A query param, not a hash — a
// hash-only change is a fragment navigation and never re-runs main.ts.
if (location.search.includes("nolens")) {
  const proto = HTMLCanvasElement.prototype as unknown as {
    getContext: (kind: string) => unknown;
  };
  const orig = proto.getContext;
  proto.getContext = function patched(this: HTMLCanvasElement, kind: string) {
    if (kind === "webgl2") return null;
    return orig.call(this, kind as "2d");
  };
}

applyPlatformDataset("linux");
initTheme();
const pinia = createPinia();
const app = createApp(App);
app.use(pinia);
app.mount("#app");
// The palette commands are the only handle to the spike/showcase dialogs
// from outside <script setup>. They do NOT ride the public proxy mount()
// returns (script-setup bindings stay off instance.proxy — a `commands`
// read on it comes back undefined), so the lookup goes through the root
// instance's setupState, where the `commands` computed unwraps.
type ProbeCommand = { id: string; run: () => void };
const probeCommands = (): ProbeCommand[] =>
  (
    app as unknown as {
      _instance?: { setupState?: { commands?: ProbeCommand[] } };
    }
  )._instance?.setupState?.commands ?? [];

const connections = useConnectionsStore(pinia);
const tree = useObjectTreeStore(pinia);
const nav = useShellNavStore(pinia);
/* #2711/#2723: the grid's measurement surface — the driver feeds rows and
   filter text through these stores while ResultGrid renders for real. */
const queryResult = useQueryResultStore(pinia);
const gridFilter = useGridFilterStore(pinia);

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

  /** #2690: the boot recon storm — every saved dial fired AT ONCE (the
   * field state: under `?fail=1` all five die and the #2655 stack fills
   * in the same window). connectAll's sequential awaits would hide it. */
  async storm(): Promise<number> {
    const items = connections.items.slice();
    await Promise.allSettled(items.map((c) => connections.ensureConnected(c.id)));
    await settle();
    return items.length;
  },

  /** The first saved connection's id — the expand-tree phase's target. */
  conn0(): string {
    return connections.items[0]?.id ?? "";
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

  /** Run any palette command by id (glass.spike / glass.showcase / home…).
   * #2643: the driver opens the measurement objects through this. */
  runCommand(id: string): boolean {
    const cmd = probeCommands().find((c) => c.id === id);
    if (!cmd) return false;
    cmd.run();
    return true;
  },
  /** Open the glass spike dialog (VITE_GLASS_SPIKE=1 builds). */
  openSpike(): boolean {
    return probe.runCommand("glass.spike");
  },
  /** #2643: the wave-2b controls showcase — the same palette command the
   * driver opens for the kit-controls measurement. */
  openShowcase(): boolean {
    return probe.runCommand("glass.showcase");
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
   * backdrop re-rasters, so the three states measure real cost.
   * `selector` (default the spike's surfaces) re-points the oscillation at
   * another object — #2643 measures it over the controls showcase and the
   * connection-home strip. */
  workload(on: boolean, selector?: string): void {
    const sel = selector ?? ".spike-surface, .spike-row";
    const apply = (transform: string) => {
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        el.style.transform = transform;
      }
    };
    if (on && workloadRaf === 0) {
      const t0 = performance.now();
      const tick = () => {
        const dx = Math.sin((performance.now() - t0) / 380) * 6;
        apply(`translate3d(${dx.toFixed(2)}px, ${(dx / 2).toFixed(2)}px, 0)`);
        workloadRaf = requestAnimationFrame(tick);
      };
      workloadRaf = requestAnimationFrame(tick);
    } else if (!on && workloadRaf !== 0) {
      cancelAnimationFrame(workloadRaf);
      workloadRaf = 0;
      apply("");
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
  /** #2643: the #2617 gate's frame-delta chart (drive.mjs's overlay,
   * lifted into the probe so every engine leg shares one drawing): paints
   * the rAF timeline against the 8.3/16.6 ms budget lines into a fixed
   * `#probe-chart` overlay. The driver screenshots the element and calls
   * chartOff() afterwards. */
  chart(from: number, to: number): void {
    const list = probe.timeline(from, to).filter((d) => d > 0);
    let host = document.getElementById("probe-chart");
    if (!host) {
      host = document.createElement("div");
      host.id = "probe-chart";
      host.style.cssText =
        "position:fixed;inset:0;z-index:99999;background:#101418;display:flex;align-items:center;justify-content:center";
      document.body.append(host);
    }
    host.innerHTML = "";
    const c = document.createElement("canvas");
    c.width = 1240;
    c.height = 420;
    host.append(c);
    const g = c.getContext("2d");
    if (!g) return;
    g.fillStyle = "#101418";
    g.fillRect(0, 0, c.width, c.height);
    const maxMs = Math.min(40, Math.max(12, ...list) * 1.1);
    // budget lines: 8.3 (120 Hz) and 16.6 (60 Hz)
    for (const [ms, col, lab] of [
      [8.3, "#3fb950", "8.3 ms (120 Hz budget)"],
      [16.6, "#d29922", "16.6 ms (60 Hz)"],
    ] as const) {
      const y = c.height - (ms / maxMs) * c.height;
      g.strokeStyle = col;
      g.setLineDash([6, 6]);
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(c.width, y);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = col;
      g.font = "16px sans-serif";
      g.fillText(lab, 10, y - 6);
    }
    g.strokeStyle = "#58a6ff";
    g.lineWidth = 1.5;
    g.beginPath();
    const step = c.width / Math.max(1, list.length);
    list.forEach((d, i) => {
      const y = c.height - (Math.min(d, maxMs) / maxMs) * c.height;
      if (i === 0) g.moveTo(0, y);
      else g.lineTo(i * step, y);
    });
    g.stroke();
    g.fillStyle = "#c9d1d9";
    g.font = "18px sans-serif";
    const s = [...list].sort((a, b) => a - b);
    g.fillText(
      `${list.length} frames · p50 ${s[(s.length / 2) | 0]?.toFixed(2)} · p95 ${s[(s.length * 0.95) | 0]?.toFixed(2)} · max ${s[s.length - 1]?.toFixed(2)} ms`,
      10,
      24,
    );
  },
  chartOff(): void {
    document.getElementById("probe-chart")?.remove();
  },
  /** #2705 — stream `batches`×`size` rows through queryResult with the
   * grid open (ConnectionHome → sql tab), so the frame recorder watches
   * the displayRows/Glide repaint path the front-allocation audit (#1)
   * changed. Yields between batches like the real stream does. */
  async streamGrid(batches: number, size: number): Promise<number> {
    const query = queryResult;
    const conn = connections.items[0];
    if (conn != null) nav.selectConnection(conn.id);
    nav.homeTab = "sql";
    query.feedEvent({
      type: "columns",
      names: Array.from({ length: 8 }, (_, i) => `c${i}`),
    });
    await settle();
    let offset = 0;
    for (let b = 0; b < batches; b++) {
      const rows = Array.from({ length: size }, (_, i) =>
        Array.from({ length: 8 }, (_, c) =>
          c === 0 ? null : `${offset + i}:${c}`,
        ),
      );
      query.feedEvent({ type: "rows", rows, offset });
      offset += size;
      await new Promise((r) => setTimeout(r, 50));
    }
    await settle();
    return offset;
  },

  /** #2711/#2723: mount the REAL ResultGrid (store-driven, no props) into a
   * fixed overlay — the grid renders through the same Vue→React→Glide path
   * the app uses. The driver feeds it via stores.queryResult/gridFilter. */
  gridMount(width = 1200, height = 640): void {
    if (gridApp) return;
    gridHost = document.createElement("div");
    gridHost.id = "grid-probe";
    gridHost.style.cssText = `position:fixed;left:0;top:0;z-index:99998;width:${width}px;height:${height}px;background:#101418`;
    document.body.append(gridHost);
    gridApp = createApp(ResultGrid);
    gridApp.use(pinia);
    gridApp.mount(gridHost);
  },
  gridUnmount(): void {
    gridApp?.unmount();
    gridApp = null;
    gridHost?.remove();
    gridHost = null;
  },
  stores: { connections, tree, nav, queryResult, gridFilter },
  bootMs: () => bootTs,
};

(window as unknown as Record<string, unknown>).__probe = probe;
bootTs = performance.now();

export { probe, deltas, longTasks };