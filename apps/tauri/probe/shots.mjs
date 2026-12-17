//! #2725 wave B — the before/after frame rig. Headless Chromium over the
//! shots.html harness: one scenario per pass, light+dark, into
//! <outdir>/{before,after}/<theme>-<scenario>.png. The two legs run
//! against two vite dev servers (origin/dev worktree = before, the wave
//! branch = after); see the PR body for the capture command.
//!
//! Run: node probe/shots.mjs <outdir> <port> [scenarios…]
import { mkdirSync } from "node:fs";
import { chromium } from "/home/zhuchka/.npm/_npx/e41f203b7505f1fb/node_modules/playwright-core/index.mjs";

const OUT = process.argv[2] ?? "/tmp/shots-2725";
const PORT = process.argv[3] ?? "5199";
const SCENARIOS = process.argv.slice(4).length
  ? process.argv.slice(4)
  : ["status", "sql", "chart", "groupings", "redis", "rediscli", "mongo", "mongoindexes", "mql"];
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  executablePath: "/usr/bin/chromium",
  headless: true,
  args: ["--no-sandbox", "--use-gl=angle", "--use-angle=gl", "--disable-dev-shm-usage"],
});

for (const theme of ["light", "dark"]) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: theme,
  });
  for (const scenario of SCENARIOS) {
    const page = await context.newPage();
    page.on("pageerror", (e) =>
      console.log(`[pageerror ${scenario}/${theme}]`, String(e).slice(0, 160)),
    );
    await page.goto(`http://localhost:${PORT}/shots.html#${scenario}`);
    await page.waitForFunction("window.__shotsReady === true", null, {
      timeout: 20000,
    });
    // Let the settle paints land (glass blur + the motion settle frames).
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/${theme}-${scenario}.png` });
    await page.close();
    console.log(`shot ${theme}-${scenario}.png`);
  }
  await context.close();
}

await browser.close();