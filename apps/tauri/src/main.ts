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
    };
    requestAnimationFrame(tick);
  })
  .catch(() => undefined);
