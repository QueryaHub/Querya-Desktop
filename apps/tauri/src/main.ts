import { createApp } from "vue";
import { createPinia } from "pinia";
import { invoke } from "@tauri-apps/api/core";
import App from "./App.vue";
import { mark } from "./perfMarks";

// #2628 cold-start clock: the webview's own t0 — everything later (mount,
// first frame, rows, connect) is measured against the Rust process start.
mark("webview_module_eval");
import "./styles/icons.css";
import "./styles/base.css";
import { initTheme } from "./theme/queryaTheme";
import {
  applyPlatformDataset,
  detectPlatformFromUa,
  resolvePlatform,
} from "./ui/platform";

// Sync UA hint immediately; Rust `host_platform` corrects it before paint settles.
applyPlatformDataset(detectPlatformFromUa());
void resolvePlatform().then(applyPlatformDataset);
initTheme();

const app = createApp(App);
app.use(createPinia());
app.mount("#app");
// The first presented frame — the rAF after mount is the earliest honest
// paint signal the page itself can see (#2628 cold start).
requestAnimationFrame(() => mark("first_frame"));

/** #2639: the frame-time chart for the report screenshots — the page is
 * the only surface WebKitGTK exposes to the compositor's screenshot tool,
 * so the timeline lands in a fixed overlay canvas under QUERYA_PERF=1. */
function drawFrameChart(
  deltas: number[],
  q: (p: number) => number,
): void {
  const c = document.createElement("canvas");
  c.width = 640;
  c.height = 220;
  c.style.cssText =
    "position:fixed;top:8px;right:8px;z-index:9999;border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.5)";
  document.body.append(c);
  const g = c.getContext("2d");
  if (!g) return;
  const maxMs = Math.min(40, Math.max(12, deltas[deltas.length - 1] ?? 0) * 1.1);
  g.fillStyle = "rgba(16,20,24,0.92)";
  g.fillRect(0, 0, c.width, c.height);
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
    g.font = "13px sans-serif";
    g.fillText(lab, 8, y - 4);
  }
  g.strokeStyle = "#58a6ff";
  g.lineWidth = 1.4;
  g.beginPath();
  const step = c.width / Math.max(1, deltas.length);
  deltas.forEach((d, i) => {
    const y = c.height - (Math.min(d, maxMs) / maxMs) * c.height;
    if (i === 0) g.moveTo(0, y);
    else g.lineTo(i * step, y);
  });
  g.stroke();
  g.fillStyle = "#c9d1d9";
  g.font = "14px sans-serif";
  g.fillText(
    `frame-time · p50 ${q(0.5).toFixed(2)} · p95 ${q(0.95).toFixed(2)} · max ${(deltas.length ? [...deltas].sort((a, b) => a - b)[deltas.length - 1] : 0).toFixed(2)} ms · n=${deltas.length}`,
    8,
    20,
  );
}

// #2628: WebKitGTK has no CDP channel the way Chromium does — under
// QUERYA_PERF=1 the page reports its own 5 s rAF statistics through the
// same clock (the gate #2617 rig was Chromium/ANGLE-only).
void invoke<boolean>("perf_flag")
  .then((on) => {
    if (!on) return;
    const deltas: number[] = [];
    let last = 0;
    const t0 = performance.now();
    const tick = (ts: number) => {
      if (last) deltas.push(ts - last);
      last = ts;
      if (performance.now() - t0 < 5000) {
        requestAnimationFrame(tick);
        return;
      }
      const s = [...deltas].sort((a, b) => a - b);
      const q = (p: number) =>
        s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))] ?? 0;
      mark(
        `frames p50=${q(0.5).toFixed(2)} p95=${q(0.95).toFixed(2)} max=${(s[s.length - 1] ?? 0).toFixed(2)} drops16=${s.filter((d) => d > 16.6).length} n=${s.length}`,
      );
      drawFrameChart(deltas, q);
    };
    requestAnimationFrame(tick);
  })
  .catch(() => undefined);
