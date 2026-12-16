//! #2667 diagnose — attribute the connect/expand worst frames by part.
//! CDP Profiler (JS self-time per function) + Tracing (style/layout/paint
//! event totals) over the same probe page and phases as drive.mjs, plus
//! per-part micro-measurements (hydrate, error-stack mount, relations).
//!
//! Run: node probe/diagnose-2667.mjs [outdir]
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "/home/zhuchka/.npm/_npx/e41f203b7505f1fb/node_modules/playwright-core/index.mjs";

const OUT = process.argv[2] ?? "/tmp/probe-2667-diag";
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({
  executablePath: "/usr/bin/chromium",
  headless: false,
  args: [
    "--no-sandbox",
    "--use-gl=angle",
    "--use-angle=gl",
    "--window-size=1300,860",
    "--disable-dev-shm-usage",
  ],
});
const context = await browser.newContext();
const page = await context.newPage();
await page.setViewportSize({ width: 1280, height: 800 });
const cdp = await context.newCDPSession(page);
page.on("console", (m) => {
  if (m.type() === "error") console.log("[page error]", m.text().slice(0, 200));
});

await page.goto("http://localhost:8228/probe/index.html", {
  waitUntil: "networkidle",
});
await page.waitForFunction(() => window.__probe != null, null, { timeout: 15000 });
const hydrated = await page.evaluate(() => window.__probe.ready());
console.log("hydrated:", hydrated.join(", "));
await sleep(1200);

/* ── Profiler + Tracing over one phase ─────────────────────────────── */
async function profiled(label, action, recordMs = 2500) {
  await page.evaluate(() => window.__probe.resetLongTasks());
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 100 });
  const events = [];
  cdp.on("Tracing.dataCollected", (e) => events.push(...e.value));
  await cdp.send("Tracing.start", {
    categories: "devtools.timeline,disabled-by-default-devtools.timeline",
    transferMode: "ReportEvents",
  });
  await cdp.send("Profiler.start");
  const idx0 = await page.evaluate(() => window.__probe.frameCount());
  await action();
  await sleep(recordMs);
  const _idx1 = await page.evaluate(() => window.__probe.frameCount());
  const { profile } = await cdp.send("Profiler.stop");
  const done = new Promise((r) => cdp.once("Tracing.tracingComplete", r));
  await cdp.send("Tracing.end");
  await done;
  await cdp.send("Profiler.disable");

  // JS self-time per call frame.
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  const total = profile.samples?.length ?? 0;
  for (const id of profile.samples ?? []) {
    const n = byId.get(id);
    if (!n) continue;
    const cf = n.callFrame;
    const key =
      (cf.functionName || "(anonymous)") +
      "  @" +
      (cf.url || "").replace(/^http:\/\/localhost:8228/, "") +
      ":" +
      cf.lineNumber;
    self.set(key, (self.get(key) ?? 0) + 1);
  }
  const _msPerSample = total > 0 ? (profile.endTime - profile.startTime) / 1e6 / total : 0;
  const topJs = [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 18)
    .map(([k, v]) => `${((v / total) * 100).toFixed(1)}%  ${k}`);

  // Render-pipeline event totals + the worst frames' composition.
  const evTotals = new Map();
  const long = [];
  for (const e of events) {
    if (e.ph !== "X" || !e.dur) continue;
    evTotals.set(e.name, (evTotals.get(e.name) ?? 0) + e.dur / 1000);
    if (
      ["UpdateLayoutTree", "Layout", "Paint", "FunctionCall", "TimerFire", "EventDispatch", "FireAnimationFrame"].includes(e.name) &&
      e.dur / 1000 > 4
    ) {
      const d = e.args?.data ?? {};
      long.push({
        name: e.name,
        ms: +(e.dur / 1000).toFixed(1),
        detail: [
          d.functionName ? `fn=${d.functionName}` : "",
          d.url ? `url=${String(d.url).replace(/^http:\/\/localhost:8228/, "")}` : "",
          d.lineNumber != null ? `line=${d.lineNumber}:${d.columnNumber}` : "",
          d.elementClass ? `el=${d.elementClass}` : "",
        ]
          .filter(Boolean)
          .join(" "),
      });
    }
  }
  const topEvents = [...evTotals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([k, v]) => `${k}: ${v.toFixed(1)}ms`);
  const stats = await page.evaluate((i) => window.__probe.frameStats(i), idx0);
  console.log(`\n== ${label} ==`);
  console.log(
    `frames=${stats.frames} p50=${stats.p50.toFixed(2)} p95=${stats.p95.toFixed(2)} max=${stats.max.toFixed(2)} >16.6=${stats.over16} longTasks=${stats.longTasks} longTaskMs=${stats.longTaskMs.toFixed(1)}`,
  );
  console.log("top JS self-time:");
  for (const l of topJs) console.log("  " + l);
  console.log("trace totals:", topEvents.join(" | "));
  const worst = long.sort((a, b) => b.ms - a.ms).slice(0, 8);
  console.log(">8ms trace events:");
  for (const w of worst)
    console.log(`  ${w.name} ${w.ms}ms ${String(w.detail).slice(0, 90)}`);
  return { label, stats, topJs, topEvents, worst };
}

const out = {};

/* Part 0 — boot: folders.hydrate + connections.hydrate (5 profiles) and
 * the first paints ride the boot longtasks, before any phase starts. */
out.bootLongTaskMs = await page.evaluate(() =>
  performance.getEntriesByType("longtask").map((e) => +e.duration.toFixed(1)),
);

out.connect = await profiled("connect 5 drivers (cold)", () =>
  page.evaluate(() => window.__probe.connectAll()),
);
console.log("boot longtasks (ms):", JSON.stringify(out.bootLongTaskMs));

/* #2650's relations sweep fires in idle after loadRoots — what it costs
 * between connect and the expand phase. */
out.sweepIdle = await profiled("idle sweep after connect", async () => {}, 2500);

/* Part 1 — expand, per connection: post-sweep the nodes are loaded, so
 * this is the pure render/layout/transition cost of one tree. */
const ids = await page.evaluate(() =>
  window.__probe.stores.connections.items.map((c) => [c.id, c.driver]),
);
out.perConn = [];
for (const [id, driver] of ids) {
  out.perConn.push(
    await profiled(
      `expand ${driver} (render only)`,
      () => page.evaluate((cid) => window.__probe.expandTree(cid), id),
      1500,
    ),
  );
}

/* Part 2 — warm connect: everything already connected; the standing
 * per-select re-render cost without the connect I/O. */
out.warm = await profiled("connect 5 drivers (warm)", () =>
  page.evaluate(() => window.__probe.connectAll()),
  1500,
);

/* Part 3 — the glass wake: pointerdown wakes liquid-glass's rAF loop,
 * which redraws EVERY registered surface in one FunctionCall. */
out.glassWake = await profiled("glass wake (pointerdown)", async () => {
  await page.evaluate(() =>
    document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
  );
}, 1200);
out.glassSurfaces = await page.evaluate(() => ({
  glass: document.querySelectorAll("[data-glass]").length,
  surfaces: document.querySelectorAll("[data-glass-surface]").length,
}));
console.log("glass surfaces:", JSON.stringify(out.glassSurfaces));

/* ── Per-part micro-measurements (the issue's «замер по частям») ────── */

// relations timing + error-stack mount, via page-side instrumentation
out.relations = await page.evaluate(() => {
  const { connections, tree } = window.__probe.stores;
  const rows = [];
  for (const c of connections.items) {
    const st = tree.peek(c.id);
    if (!st?.roots.length) continue;
    const t0 = performance.now();
    const rel = tree.relationsOf(st.roots);
    rows.push({
      driver: c.driver,
      nodes: countNodes(st.roots),
      relations: rel ? rel.length : -1,
      ms: +(performance.now() - t0).toFixed(2),
    });
  }
  function countNodes(nodes) {
    let n = 0;
    for (const x of nodes) {
      n++;
      if (x.children?.s === "loaded") n += countNodes(x.children.items);
    }
    return n;
  }
  return rows;
});
console.log("\nrelationsOf per connection:", JSON.stringify(out.relations));

// Error-stack mount: push 3 deduped entries, time the frames until painted.
out.stack = await page.evaluate(async () => {
  const { connections } = window.__probe.stores;
  const i0 = window.__probe.frameCount();
  const t0 = performance.now();
  for (let i = 0; i < 3; i++) {
    connections.errorStack = [
      ...connections.errorStack,
      {
        key: `diag:${i}`,
        connectionId: `diag-${i}`,
        name: `diag-${i}`,
        message: "diag mount probe error message",
      },
    ];
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
  }
  const cards = document.querySelectorAll('[data-testid="connection-error-toast"]').length;
  const t1 = performance.now();
  connections.errorStack = connections.errorStack.filter((e) => !e.key.startsWith("diag:"));
  return { cards, ms: +(t1 - t0).toFixed(2), frames: window.__probe.frameCount() - i0 };
});
console.log("error-stack 3-card mount:", JSON.stringify(out.stack));

writeFileSync(`${OUT}/diag.json`, JSON.stringify(out, null, 1));
console.log(`\nwrote ${OUT}/diag.json`);
await browser.close();