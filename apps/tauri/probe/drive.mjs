//! #2628 perf review — the measurement driver. Headful Chromium (the
//! 120 Hz Hyprland display — headless pins a 60 Hz virtual vsync) + CDP,
//! the gate #2617 rig extended to the dogfood state: the probe page over
//! the 5-connection fixture backend.
//!
//! Run: `node probe/drive.mjs [outdir]` → results.json + screenshots.
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "/home/zhuchka/.npm/_npx/e41f203b7505f1fb/node_modules/playwright-core/index.mjs";

const OUT = process.argv[2] ?? "/tmp/probe-2628";
mkdirSync(`${OUT}/shots`, { recursive: true });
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
await cdp.send("Performance.enable");

page.on("console", (m) => {
  if (m.type() === "error") console.log("[page error]", m.text().slice(0, 200));
});

async function metrics() {
  const { metrics: ms } = await cdp.send("Performance.getMetrics");
  const get = (n) => ms.find((x) => x.name === n)?.value ?? 0;
  return {
    taskMs: get("TaskDuration") * 1000,
    heapBytes: get("JSHeapUsedSize"),
    nodes: get("Nodes"),
    layoutCount: get("LayoutCount"),
    recalcCount: get("RecalcStyleCount"),
  };
}

const results = [];

/** One measured phase: mark → action → record → stats + CPU/heap deltas. */
async function phase(label, action, recordMs = 3000, { gc = false } = {}) {
  if (gc) {
    await cdp.send("HeapProfiler.collectGarbage");
    await sleep(250);
  }
  const before = await metrics();
  const idx0 = await page.evaluate(() => window.__probe.frameCount());
  const t0 = Date.now();
  await action();
  await sleep(recordMs);
  const _idx1 = await page.evaluate(() => window.__probe.frameCount());
  const after = await metrics();
  const stats = await page.evaluate(
    (i) => window.__probe.frameStats(i),
    idx0,
  );
  const row = {
    label,
    wallMs: Date.now() - t0,
    frames: stats.frames,
    fps: +stats.fps.toFixed(1),
    p50: +stats.p50.toFixed(2),
    p95: +stats.p95.toFixed(2),
    max: +stats.max.toFixed(2),
    over12: stats.over12,
    over16: stats.over16,
    cpuMsPerFrame: +((after.taskMs - before.taskMs) / Math.max(1, stats.frames)).toFixed(2),
    heapMB: +(after.heapBytes / 1048576).toFixed(1),
    heapDeltaMB: +((after.heapBytes - before.heapBytes) / 1048576).toFixed(2),
    nodes: after.nodes,
    layouts: after.layoutCount - before.layoutCount,
    recalcs: after.recalcCount - before.recalcCount,
  };
  results.push(row);
  console.log(
    `${label.padEnd(28)} fps=${row.fps} p50=${row.p50} p95=${row.p95} max=${row.max} >16.6=${row.over16} cpu=${row.cpuMsPerFrame}ms heap=${row.heapMB}MB`,
  );
  return row;
}

/** In-page frame-time chart → element screenshot (the report's graphs).
 * #2704 M4: one copy of the drawing — the probe's __probe.chart, which
 * also survives a zero-frame phase (the driver's old copy crashed on
 * `s[0].toFixed` when a phase recorded no frames). */
async function chart(name, fromIdx, toIdx) {
  await page.evaluate(([f, t]) => window.__probe.chart(f, t), [fromIdx, toIdx]);
  await sleep(150);
  await page.locator("#probe-chart").screenshot({ path: `${OUT}/shots/${name}.png` });
  await page.evaluate(() => window.__probe.chartOff());
}

const shot = (name, opts = {}) =>
  page.screenshot({ path: `${OUT}/shots/${name}.png`, ...opts });

/* ------------------------------------------------------------------ */
/* Boot.                                                               */
/* ------------------------------------------------------------------ */

await page.goto("http://localhost:8228/probe/index.html", {
  waitUntil: "networkidle",
});
await page.waitForFunction(() => window.__probe != null, null, { timeout: 15000 });
const hydrated = await page.evaluate(() => window.__probe.ready());
console.log("hydrated:", hydrated.join(", "));
await sleep(1200); // fonts + first paints settle
await shot("01-boot-5conn");

// Rig sanity: the display must lock 120 Hz for the numbers to mean it.
await phase("rig idle (sanity)", async () => {}, 3000);

/* ------------------------------------------------------------------ */
/* (1) fps dogfood — connect / expand / scroll / switch.                */
/* ------------------------------------------------------------------ */

await phase("connect 5 drivers", () => page.evaluate(() => window.__probe.connectAll()), 2500);
await shot("02-connected-5");

const expandIdx0 = await page.evaluate(() => window.__probe.frameCount());
await phase(
  "expand all 5 trees",
  async () => {
    const ids = await page.evaluate(() =>
      window.__probe.stores.connections.items.map((c) => c.id),
    );
    for (const id of ids) {
      await page.evaluate((cid) => window.__probe.expandTree(cid), id);
    }
  },
  2500,
);
await chart("chart-expand-all", expandIdx0, await page.evaluate(() => window.__probe.frameCount()));
await shot("03-expanded-all-trees", { fullPage: false });

const scrollIdx0 = await page.evaluate(() => window.__probe.frameCount());
await phase(
  "sidebar scroll (expanded)",
  () => page.evaluate(() => window.__probe.scrollSidebar(3000)),
  500,
);
await chart("chart-sidebar-scroll", scrollIdx0, await page.evaluate(() => window.__probe.frameCount()));

/* #2705 — the grid displayRows stream: 20×256-row batches through the
   OPEN grid while the recorder watches (the before/after chart for the
   tail-only stringify fix, issue #2705 hotspot #1). */
const streamIdx0 = await page.evaluate(() => window.__probe.frameCount());
await phase(
  "grid stream 5k rows (#2705)",
  () => page.evaluate(() => window.__probe.streamGrid(20, 256)),
  2500,
);
await chart(
  "chart-grid-stream",
  streamIdx0,
  await page.evaluate(() => window.__probe.frameCount()),
);
await shot("04-grid-stream");

// Collection switching — mongo collections + redis keys, heap per switch.
const switchPhase = await page.evaluate(async () => {
  const { connections, tree, nav } = window.__probe.stores;
  const byDriver = (d) => connections.items.find((c) => c.driver === d);
  const heapAt = (label) => ({
    label,
    heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : 0,
  });
  const out = { mongo: [], redis: [] };
  const mongo = byDriver("mongo");
  await connections.select(mongo.id);
  nav.toggleExpanded(mongo.id);
  await new Promise((r) => setTimeout(r, 600));
  const roots = tree.peek(mongo.id).roots;
  const qdb = roots.find((r) => r.name === "querya");
  if (qdb) {
    await tree.expandNode(mongo.id, qdb);
    for (const coll of qdb.children.items) {
      const i0 = window.__probe.frameCount();
      nav.selectObject({
        connectionId: mongo.id,
        name: coll.name,
        kind: "collection",
        objectId: coll.id,
        schema: null,
      });
      await new Promise((r) => setTimeout(r, 450));
      out.mongo.push({
        name: coll.name,
        ...heapAt(coll.name),
        frames: window.__probe.frameCount() - i0,
      });
    }
  }
  const redis = byDriver("redis");
  await connections.select(redis.id);
  nav.toggleExpanded(redis.id);
  await new Promise((r) => setTimeout(r, 600));
  const rroots = tree.peek(redis.id).roots;
  if (rroots[0]) {
    await tree.expandNode(redis.id, rroots[0]);
    for (const key of (rroots[0].children.items ?? []).slice(0, 8)) {
      const i0 = window.__probe.frameCount();
      nav.selectObject({
        connectionId: redis.id,
        name: key.name,
        kind: "key",
        objectId: key.id,
        schema: null,
      });
      await new Promise((r) => setTimeout(r, 350));
      out.redis.push({
        name: key.name,
        ...heapAt(key.name),
        frames: window.__probe.frameCount() - i0,
      });
    }
  }
  return out;
});
console.log("mongo switches:", JSON.stringify(switchPhase.mongo.map((m) => `${m.name}:${m.heapMB.toFixed(1)}MB`)));
console.log("redis switches:", JSON.stringify(switchPhase.redis.map((m) => `${m.name}:${m.heapMB.toFixed(1)}MB`)));
await shot("04-redis-keys-view");

/* ------------------------------------------------------------------ */
/* (4) Memory — expand/collapse cycles, heap after GC.                  */
/* ------------------------------------------------------------------ */

await phase("memory baseline", async () => {}, 1500, { gc: true });
const memRows = [];
for (let cycle = 0; cycle < 5; cycle++) {
  const ids = await page.evaluate(() =>
    window.__probe.stores.connections.items.map((c) => c.id),
  );
  for (const id of ids) {
    await page.evaluate((cid) => window.__probe.expandTree(cid), id);
  }
  await sleep(300);
  for (const id of ids) {
    await page.evaluate((cid) => window.__probe.collapseTree(cid), id);
  }
  const m = await metrics();
  memRows.push({ cycle, heapMB: +(m.heapBytes / 1048576).toFixed(2), nodes: m.nodes });
}
await cdp.send("HeapProfiler.collectGarbage");
await sleep(300);
const memFinal = await metrics();
console.log("mem cycles:", JSON.stringify(memRows));
console.log("heap after 5 cycles + GC:", (memFinal.heapBytes / 1048576).toFixed(2), "MB,", memFinal.nodes, "nodes");
results.push({
  label: "memory 5×expand/collapse",
  heapMBAfterGC: +(memFinal.heapBytes / 1048576).toFixed(2),
  nodesAfterGC: memFinal.nodes,
  cycles: memRows,
});

/* ------------------------------------------------------------------ */
/* (5) Glass surfaces — lens / CSS / frost-0, two window sizes.         */
/* ------------------------------------------------------------------ */

/** The spike dialog: the palette command when the instance proxy exposes
 * it, else the real user path (Ctrl+P → click the entry). */
async function openSpike() {
  const direct = await page
    .evaluate(() => window.__probe.openSpike())
    .catch(() => false);
  if (direct) {
    await sleep(700);
    return true;
  }
  await page.keyboard.press("Control+p");
  await sleep(500);
  const ok = await page
    .getByText("Open Glass Spike", { exact: false })
    .first()
    .click({ timeout: 2500 })
    .then(() => true)
    .catch(() => false);
  await sleep(700);
  return ok;
}

const spikeOpen = await openSpike();
console.log("spike open:", spikeOpen);
await sleep(400);

for (const [w, h] of [
  [1280, 800],
  [1920, 1080],
]) {
  if (w !== 1280) await page.setViewportSize({ width: w, height: h });
  await sleep(700);
  const tag = `${w}x${h}`;
  // (a) lens ON — WebGL2 refraction at frost 0.35, gate's oscillation on.
  // The lens decision is made at surface creation: toggle, close, reopen.
  await page.evaluate(() => {
    window.__probe.setFrost(0.35);
    window.__probe.setLens(true);
  });
  await page.keyboard.press("Escape");
  await sleep(350);
  await openSpike();
  await page.evaluate(() => window.__probe.workload(true));
  const lensIdx = await page.evaluate(() => window.__probe.frameCount());
  await phase(`glass lens ON @${tag}`, async () => {}, 4000);
  await chart(`chart-lens-${tag}`, lensIdx, await page.evaluate(() => window.__probe.frameCount()));
  if (w === 1280) await shot("05-glass-lens-1280");
  // (b) CSS backdrop-filter fallback — webgl2 off, surface recreated
  await page.evaluate(() => window.__probe.workload(false));
  await page.evaluate(() => window.__probe.setLens(false));
  await page.keyboard.press("Escape");
  await sleep(350);
  await openSpike();
  await page.evaluate(() => window.__probe.workload(true));
  const _cssIdx = await page.evaluate(() => window.__probe.frameCount());
  await phase(`glass CSS fallback @${tag}`, async () => {}, 4000);
  if (w === 1280) await shot("06-glass-css-1280");
  // (c) frost 0 — motion-flat state through the same sink
  await page.evaluate(() => window.__probe.setFrost(0));
  const _frostIdx = await page.evaluate(() => window.__probe.frameCount());
  await phase(`glass frost-0 @${tag}`, async () => {}, 4000);
  if (w === 1280) await shot("07-glass-frost0-1280");
  await page.evaluate(() => window.__probe.setFrost(0.35));
  await page.evaluate(() => window.__probe.workload(false));
  await page.keyboard.press("Escape");
  await sleep(400);
}
await page.setViewportSize({ width: 1280, height: 800 });

/* ------------------------------------------------------------------ */
/* Wave surfaces — dialogs/panels on the glass tokens (fps + shots).    */
/* ------------------------------------------------------------------ */

await phase("preferences dialog (wave 2a)", async () => {
  await page.keyboard.press("Control+,");
}, 2500);
await shot("08-preferences-glass");
await page.keyboard.press("Escape");
await sleep(400);

await phase("command palette (wave 1)", async () => {
  await page.keyboard.press("Control+p");
}, 2500);
await shot("09-command-palette");
await page.keyboard.press("Escape");
await sleep(400);

await phase("quick switcher (wave 1)", async () => {
  await page.keyboard.press("Control+k");
}, 2500);
await shot("10-quick-switcher");
await page.keyboard.press("Escape");

/* ------------------------------------------------------------------ */
/* Wrap-up.                                                            */
/* ------------------------------------------------------------------ */

const unhandled = await page.evaluate(() => window.__probe.unhandled());
console.log("unhandled invoke commands:", JSON.stringify(unhandled));
writeFileSync(
  `${OUT}/results.json`,
  JSON.stringify({ results, switchPhase, memRows, memFinalHeapMB: +(memFinal.heapBytes / 1048576).toFixed(2), unhandled }, null, 1),
);
console.log(`\nwrote ${OUT}/results.json + ${OUT}/shots/`);
await browser.close();