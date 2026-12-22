//! #2643 — the #2617 gate's tail under the wave-2b KIT CONTROLS: the
//! 13-control glass showcase and the connection-home strip, the three
//! glass states of #2617 ((a) WebGL2 lens ON, (b) CSS backdrop-filter,
//! (c) motion off → frost 0), the same probe — rAF deltas over 5 s with
//! the warmup dropped + CDP Performance.TaskDuration.
//!
//! This is the Chromium/ANGLE leg (#2617's engine — the CDP reference).
//! The WebKitGTK leg runs probe/harness-webkit.py (system webkit2gtk-4.1;
//! CDP does not exist there, so the page's longtask observer + the rAF
//! stats stand in for TaskDuration).
//!
//! Run: node probe/drive-2643.mjs [outdir]   (vite dev server on :8228)
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "/home/zhuchka/.npm/_npx/e41f203b7505f1fb/node_modules/playwright-core/index.mjs";

const OUT = process.argv[2] ?? "/tmp/probe-2643-chromium";
mkdirSync(`${OUT}/shots`, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SHOWCASE_SEL = ".showcase-surface, .showcase-body .row";
// #2717 m13: the strip is keyed on its testid, not `.strip` — that class
// is re-declared in three panels (ConnectionHome / TableObjectView /
// ResultViewPane), so a bare class selector is ambiguous.
const STRIP_SEL = '[data-testid="home-strip"]';
// The #2617 states: lens decision at surface creation → the dialog is
// recreated per state; frost-0 rides the CSS state (drive.mjs precedent).
const STATES = [
  { key: "a-lens", lens: true, frost: 0.35, remount: true },
  { key: "b-css", lens: false, frost: 0.35, remount: true },
  { key: "c-frost0", lens: false, frost: 0, remount: false },
];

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
    layouts: get("LayoutCount"),
    recalcs: get("RecalcStyleCount"),
  };
}

const results = [];

/** One measured phase: apply → (re)open → workload → 1.2 s warmup dropped
 * → 5 s record → rAF stats + CDP TaskDuration delta.
 * The kit memoizes the lens decision (liquid-glass-core caches the webgl2
 * program bundle on the FIRST probe — `k`), so a setLens(false) patch
 * after boot never re-runs it: the CSS state gets a FRESH page (reload +
 * re-hydrate), then the patch, then the dialog. frost needs no reload —
 * it is a live sink (glassSettings). */
async function phase(label, sel, st, open) {
  if (st.remount) {
    // A fresh page per lens state: the kit memoizes the lens decision at
    // the first webgl2 probe and the boot surfaces probe before any hook
    // — the ?nolens=1 query patches getContext at module init instead.
    await page.goto(
      `http://localhost:8228/probe/index.html${st.lens ? "" : "?nolens=1"}`,
      { waitUntil: "networkidle" },
    );
    await page.waitForFunction(
      () => window.__probe != null,
      null,
      { timeout: 20000 },
    );
    await page.evaluate(() => window.__probe.ready());
  }
  await page.evaluate(
    ([l, f]) => {
      window.__probe.setLens(l);
      window.__probe.setFrost(f);
    },
    [st.lens, st.frost],
  );
  if (st.remount) {
    await open();
    await sleep(800);
    console.log(
      `  [${label}] eyebrow:`,
      await page.evaluate(
        () =>
          document
            .querySelector(".eyebrow")
            ?.textContent?.trim()
            .replace(/\s+/g, " ") ?? "",
      ),
    );
  }
  await page.evaluate((s) => window.__probe.workload(true, s), sel);
  await sleep(1200); // warmup — the surface settles, the lens compiles
  const before = await metrics();
  await page.evaluate(() => window.__probe.resetLongTasks());
  const idx0 = await page.evaluate(() => window.__probe.frameCount());
  const t0 = Date.now();
  await sleep(5000);
  const idx1 = await page.evaluate(() => window.__probe.frameCount());
  const after = await metrics();
  const stats = await page.evaluate((i) => window.__probe.frameStats(i), idx0);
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
    cpuMsPerFrame: +(
      (after.taskMs - before.taskMs) /
      Math.max(1, stats.frames)
    ).toFixed(2),
    longTasks: stats.longTasks,
    longTaskMs: +stats.longTaskMs.toFixed(1),
    heapDeltaMB: +((after.heapBytes - before.heapBytes) / 1048576).toFixed(2),
    nodes: after.nodes,
    layouts: after.layouts - before.layouts,
    recalcs: after.recalcs - before.recalcs,
  };
  results.push(row);
  console.log(
    `${label.padEnd(30)} fps=${row.fps} p50=${row.p50} p95=${row.p95} max=${row.max} >12.5=${row.over12} >16.6=${row.over16} cpu=${row.cpuMsPerFrame}ms lt=${row.longTasks}/${row.longTaskMs}ms`,
  );
  await chart(`${label}`, idx0, idx1);
  await page.evaluate((s) => window.__probe.workload(false, s), sel);
  return row;
}

/** The gate's frame-delta chart → element screenshot (the report's graphs). */
async function chart(name, fromIdx, toIdx) {
  await page.evaluate(([f, t]) => window.__probe.chart(f, t), [fromIdx, toIdx]);
  await sleep(200);
  await page
    .locator("#probe-chart")
    .screenshot({ path: `${OUT}/shots/chart-${name}.png` })
    .catch(() => {});
  await page.evaluate(() => window.__probe.chartOff());
}

const shot = (name) =>
  page.screenshot({ path: `${OUT}/shots/${name}.png` }).catch(() => {});

/** The #2643 first runs showed the XWayland/ANGLE frame clock dropping
 * to 60 after the lens-surface teardown and recovering on its own — the
 * main thread never blocks (cpu ~1 ms, zero longtasks in both periods),
 * so the 60-rows are vsync-locked, not cost-locked. The gate: wait for
 * the 120 Hz clock before every measured phase (≤ 4 × 3 s tries). */
async function idleGate(what) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await idle(`gate ${what} try${attempt}`);
    if (row.fps >= 100) return row;
    await sleep(2000);
  }
  return results[results.length - 1];
}

/** The rig sanity phase as a named row — called before each leg and
 * between the strip states (the #2643 first run showed the strip leg
 * drifting; the idle rows say whether the display or the page did it). */
async function idle(label) {
  const m0 = await metrics();
  const idx = await page.evaluate(() => window.__probe.frameCount());
  await sleep(3000);
  const stats = await page.evaluate((i) => window.__probe.frameStats(i), idx);
  const m1 = await metrics();
  const row = {
    label,
    fps: +stats.fps.toFixed(1),
    p50: +stats.p50.toFixed(2),
    p95: +stats.p95.toFixed(2),
    max: +stats.max.toFixed(2),
    nodes: m1.nodes,
    layouts: m1.layouts - m0.layouts,
    recalcs: m1.recalcs - m0.recalcs,
  };
  results.push(row);
  console.log(
    `${label.padEnd(30)} fps=${row.fps} p50=${row.p50} p95=${row.p95} max=${row.max} nodes=${row.nodes} Δlayouts=${row.layouts}`,
  );
  return row;
}

/* ------------------------------------------------------------------ */
/* Boot + rig sanity (the display must lock 120 Hz for the numbers).   */
/* ------------------------------------------------------------------ */

await page.goto("http://localhost:8228/probe/index.html", {
  waitUntil: "networkidle",
});
await page.waitForFunction(() => window.__probe != null, null, { timeout: 20000 });
const hydrated = await page.evaluate(() => window.__probe.ready());
console.log("hydrated:", hydrated.join(", "));
await sleep(1200);
await shot("01-boot");
await idle("rig idle (sanity)");

const ONLY = process.env.ONLY ?? ""; // "showcase" | "strip" — diagnostics

/* ------------------------------------------------------------------ */
/* (1) The 13-control glass showcase.                                  */
/* ------------------------------------------------------------------ */

const openShowcase = async () => {
  const ok = await page.evaluate(() => window.__probe.openShowcase());
  if (!ok) throw new Error("glass.showcase command missing");
  await page
    .waitForSelector('[data-testid="glass-controls-showcase"]', { timeout: 5000 })
    .catch(() => {});
};

if (!ONLY || ONLY === "showcase") {
  for (const st of STATES) {
    await idleGate(`showcase ${st.key}`);
    await phase(`showcase ${st.key}`, SHOWCASE_SEL, st, openShowcase);
    if (st.key === "a-lens") await shot("02-showcase-lens");
    if (st.key === "b-css") await shot("03-showcase-css");
    if (st.key === "c-frost0") await shot("04-showcase-frost0");
  }
  await page.keyboard.press("Escape");
  await sleep(400);
}

/* ------------------------------------------------------------------ */
/* (2) The connection-home strip (re-seated on the kit GlassTabs).     */
/* ------------------------------------------------------------------ */

await page.evaluate(async () => {
  const c = window.__probe.stores.connections.items[0];
  await window.__probe.stores.connections.select(c.id);
});
await page.evaluate(() => window.__probe.runCommand("home"));
await page.waitForSelector(STRIP_SEL, { timeout: 5000 });
await sleep(600);
console.log(
  "strip canvases (lens surfaces):",
  await page.evaluate(
    (s) => document.querySelectorAll(`${s} canvas`).length,
    STRIP_SEL,
  ),
);
await shot("05-home-strip");

if (!ONLY || ONLY === "strip") {
  for (const st of STATES) {
    // The strip carries no lens canvas (house CSS glass + the line-variant
    // tabs) — no remount needed; the states still measure the same surface.
    await idleGate(`strip ${st.key}`);
    await phase(`strip ${st.key}`, STRIP_SEL, { ...st, remount: false }, async () => {});
  }
}

/* ------------------------------------------------------------------ */
/* Wrap-up.                                                            */
/* ------------------------------------------------------------------ */

writeFileSync(
  `${OUT}/results.json`,
  JSON.stringify({ engine: "chromium", hydrated, results }, null, 1),
);
console.log(`\nwrote ${OUT}/results.json + ${OUT}/shots/`);
await browser.close();