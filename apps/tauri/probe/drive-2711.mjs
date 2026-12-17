//! #2711/#2723 probe-verification driver — the LIVE-browser magnitudes the
//! inventories derive from complexity (the vitest bench in
//! src/ui/gridRenderPerf.bench.ts is the scope proxy; this is the frame
//! clock): a real 5k×20 ResultGrid over the dogfood backend with the filter
//! ACTIVE — fps/long-tasks per re-render, the cellToText share of one
//! render via the CDP CPU profiler, and the 50k-row stream replay (256-row
//! batches, the Rust DEFAULT_BATCH) through the same filter path.
//!
//! Run: `pnpm exec vite --port 8228` + `node probe/drive-2711.mjs [outdir]`
//! → results.json + shots/. Same rig as drive.mjs (#2628): headful Chromium
//! on the 120 Hz display + CDP.
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "/home/zhuchka/.npm/_npx/e41f203b7505f1fb/node_modules/playwright-core/index.mjs";

const OUT = process.argv[2] ?? "/tmp/probe-2711";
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
await cdp.send("Profiler.enable");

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

/** One measured phase: record → action → record → frame stats + deltas. */
async function phase(label, action, recordMs = 3000, { gc = false } = {}) {
  if (gc) {
    await cdp.send("HeapProfiler.collectGarbage");
    await sleep(250);
  }
  await page.evaluate(() => window.__probe.resetLongTasks());
  const before = await metrics();
  const idx0 = await page.evaluate(() => window.__probe.frameCount());
  const t0 = Date.now();
  await action();
  await sleep(recordMs);
  const after = await metrics();
  const stats = await page.evaluate((i) => window.__probe.frameStats(i), idx0);
  const lt = await page.evaluate(() => window.__probe.longTaskList());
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
    longTasks: lt.length,
    longTaskMs: +lt.reduce((a, b) => a + b, 0).toFixed(1),
    cpuMsPerFrame: +(
      (after.taskMs - before.taskMs) /
      Math.max(1, stats.frames)
    ).toFixed(2),
    heapMB: +(after.heapBytes / 1048576).toFixed(1),
    heapDeltaMB: +((after.heapBytes - before.heapBytes) / 1048576).toFixed(2),
    nodes: after.nodes,
    layouts: after.layoutCount - before.layoutCount,
    recalcs: after.recalcCount - before.recalcCount,
  };
  results.push(row);
  console.log(
    `${label.padEnd(30)} fps=${row.fps} p50=${row.p50} p95=${row.p95} max=${row.max} >16.6=${row.over16} longTasks=${row.longTasks}(${row.longTaskMs}ms) cpu=${row.cpuMsPerFrame}ms heap=${row.heapMB}MB(+${row.heapDeltaMB})`,
  );
  return row;
}

/** Self-time share per function name over one CDP CPU profile. */
async function cpuProfile(action) {
  await cdp.send("Profiler.start");
  await action();
  const { profile } = await cdp.send("Profiler.stop");
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  let totalUs = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const n = byId.get(profile.samples[i]);
    const dt = profile.timeDeltas[i] ?? 0;
    totalUs += dt;
    const name = n?.callFrame?.functionName || "(anon)";
    self.set(name, (self.get(name) ?? 0) + dt);
  }
  const top = [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 16)
    .map(([name, us]) => ({
      name,
      ms: +(us / 1000).toFixed(1),
      sharePct: +((100 * us) / Math.max(1, totalUs)).toFixed(1),
    }));
  return { totalMs: +(totalUs / 1000).toFixed(1), top };
}

const shot = (name, opts = {}) =>
  page.screenshot({ path: `${OUT}/shots/${name}.png`, ...opts });

/** The frame-delta chart overlay → element screenshot (the #2643
 * __probe.chart — the same copy drive.mjs uses): the frame-chart for the
 * wave's before/after report. */
async function chart(name, fromIdx, toIdx) {
  await page.evaluate(([f, t]) => window.__probe.chart(f, t), [fromIdx, toIdx]);
  await sleep(150);
  await page.locator("#probe-chart").screenshot({
    path: `${OUT}/shots/${name}.png`,
  });
  await page.evaluate(() => window.__probe.chartOff());
}

/* ------------------------------------------------------------------ */
/* Boot — the same dogfood state drive.mjs measures.                    */
/* ------------------------------------------------------------------ */

await page.goto("http://localhost:8228/probe/index.html", {
  waitUntil: "networkidle",
});
await page.waitForFunction(() => window.__probe != null, null, { timeout: 15000 });
const hydrated = await page.evaluate(() => window.__probe.ready());
console.log("hydrated:", hydrated.join(", "));
await sleep(1200);

/* The bench's fixture generator — identical mixed cells (text/number/bool/
   NULL, every cellToText branch) so live and vitest numbers compare. */
const GEN = `
  const COLS = 20;
  const columns = Array.from({ length: COLS }, (_, c) => "col_" + c);
  const cell = (r, c) => {
    switch ((r * 7 + c * 3) % 10) {
      case 0: return null;
      case 1: return r * 1000 + c;
      case 2: return true;
      default: return "value_" + r + "_" + c;
    }
  };
  const makeRows = (n, from) =>
    Array.from({ length: n }, (_, rr) => {
      const r = (from ?? 0) + rr;
      return Array.from({ length: COLS }, (_, c) => cell(r, c));
    });
`;

/* ------------------------------------------------------------------ */
/* (1) #2711 F1 — the 5k×20 grid + filter active.                      */
/* ------------------------------------------------------------------ */

await page.evaluate(() => window.__probe.gridMount());
await page.evaluate(
  /* js */ `(() => { const { queryResult } = window.__probe.stores;
    ${GEN}
    queryResult.setSnapshot({ columns, rows: makeRows(5000) });
  })()`,
);
await sleep(1500); // first paint + Glide canvas
await shot("01-grid-5k");

// Idle-after-paint baseline (frame clock sanity for the rig).
await phase("rig idle after grid paint", async () => {}, 2000);

// Filter active → the per-re-render path: displayRows re-map + worker
// clone + Glide damage, one revision bump per frame.
await page.evaluate(() => window.__probe.stores.gridFilter.setText("value_42"));
await sleep(900); // the worker round-trip settles
await shot("02-grid-5k-filtered");

// The CPU profiler spreads the re-map across anon/builtin frames (String()
// conversions, Vue effects) — time the displayRows re-map in isolation so
// its share of one browser render has an honest denominator.
const remapMs = await page.evaluate(() => {
  const { queryResult, gridFilter } = window.__probe.stores;
  const bump = () =>
    queryResult.feedEvent({
      type: "rows",
      rows: [],
      offset: queryResult.rowCount,
    });
  bump();
  void gridFilter.displayRows; // warm the computed
  const t = performance.now();
  for (let i = 0; i < 50; i++) {
    bump();
    void gridFilter.displayRows; // 100k cellToText per iteration
  }
  return (performance.now() - t) / 50;
});
console.log(`displayRows re-map 5k×20 in-browser: ${remapMs.toFixed(2)} ms/invalidation`);

const idx0 = await page.evaluate(() => window.__probe.frameCount());
await page.evaluate(() => window.__probe.resetLongTasks());
const beforeR = await metrics();
const profile = await cpuProfile(async () => {
  await page.evaluate(async () => {
    const { queryResult } = window.__probe.stores;
    for (let i = 0; i < 120; i++) {
      queryResult.feedEvent({ type: "rows", rows: [], offset: queryResult.rowCount });
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    }
  });
});
const afterR = await metrics();
const stats = await page.evaluate((i) => window.__probe.frameStats(i), idx0);
const lt = await page.evaluate(() => window.__probe.longTaskList());
const renderRow = {
  label: "filter active — 120 re-renders",
  remapMs: +remapMs.toFixed(2),
  frames: stats.frames,
  fps: +stats.fps.toFixed(1),
  p50: +stats.p50.toFixed(2),
  p95: +stats.p95.toFixed(2),
  max: +stats.max.toFixed(2),
  over16: stats.over16,
  longTasks: lt.length,
  longTaskMs: +lt.reduce((a, b) => a + b, 0).toFixed(1),
  cpuMsPerFrame: +(
    (afterR.taskMs - beforeR.taskMs) / Math.max(1, stats.frames)
  ).toFixed(2),
  heapDeltaMB: +((afterR.heapBytes - beforeR.heapBytes) / 1048576).toFixed(2),
  profile,
};
results.push(renderRow);
console.log(
  `${renderRow.label.padEnd(30)} fps=${renderRow.fps} p50=${renderRow.p50} p95=${renderRow.p95} max=${renderRow.max} >16.6=${renderRow.over16} longTasks=${renderRow.longTasks}(${renderRow.longTaskMs}ms) cpu=${renderRow.cpuMsPerFrame}ms heap+${renderRow.heapDeltaMB}MB`,
);
console.log(
  "cpu profile (self-time share):",
  profile.top.map((t) => `${t.name}:${t.sharePct}%`).join(" "),
);
await chart(
  "chart-grid-5k-filter-120-rerenders",
  idx0,
  await page.evaluate(() => window.__probe.frameCount()),
);

/* ------------------------------------------------------------------ */
/* (2) #2723 f1 — the 50k-row stream, 256-row batches, filter active.  */
/* ------------------------------------------------------------------ */

const streamIdx0 = await page.evaluate(() => window.__probe.frameCount());
await phase(
  "stream 50k×20 replay",
  async () => {
    await page.evaluate(() => window.__probe.stores.queryResult.reset());
    await page.evaluate(
      `(async () => {
        const { queryResult } = window.__probe.stores;
        ${GEN}
        queryResult.feedEvent({ type: "columns", names: columns });
        const N = 50000;
        const BATCH = 256; // the Rust DEFAULT_BATCH
        for (let i = 0; i < N; i += BATCH) {
          const rows = makeRows(Math.min(BATCH, N - i), i);
          queryResult.feedEvent({ type: "rows", rows, offset: i });
          await new Promise((r) => requestAnimationFrame(() => r(undefined)));
        }
        queryResult.feedEvent({ type: "done", row_count: N, truncated: false, elapsed_ms: 0 });
      })()`,
    );
  },
  2500,
);
await chart(
  "chart-stream-50k-filtered",
  streamIdx0,
  await page.evaluate(() => window.__probe.frameCount()),
);
await shot("03-stream-50k-filtered");

/* ------------------------------------------------------------------ */

await browser.close();
writeFileSync(
  `${OUT}/results.json`,
  JSON.stringify({ results, hydrated }, null, 2),
);
console.log(`\n→ ${OUT}/results.json + ${OUT}/shots/`);