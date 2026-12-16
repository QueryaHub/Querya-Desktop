import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// #2272: vendor→chunk table mirroring the old object-form `manualChunks`
// (same packages, same chunk names) so every listed module keeps its exact
// baseline placement; unlisted modules stay unassigned, as before. The
// object form could not express the `__vitePreload` helper's chunk (it is a
// virtual module, not a resolvable package) — see manualChunks below.
// #2273 adds the vue-runtime rows: unassigned, the runtime was absorbed into
// the vue-flow chunk and kept a static entry edge even with ErdView async.
const VENDOR_PACKAGES: ReadonlyArray<readonly [pkg: string, chunk: string]> = [
  // #2273: the vue runtime needs its own chunk home — unassigned it was
  // absorbed into the vue-flow chunk, keeping a static entry→vue-flow edge
  // even with ErdView async (boot needs vue, never vue-flow). The compiler
  // and devtools packages stay unassigned: build-time / dev-only.
  ["vue", "vue"],
  ["@vue/runtime-dom", "vue"],
  ["@vue/runtime-core", "vue"],
  ["@vue/reactivity", "vue"],
  ["@vue/shared", "vue"],
  ["react", "react"],
  ["react-dom", "react"],
  ["@glideapps/glide-data-grid", "glide"],
  ["echarts", "echarts"],
  ["@codemirror/commands", "codemirror"],
  ["@codemirror/lang-sql", "codemirror"],
  ["@codemirror/language", "codemirror"],
  ["@codemirror/state", "codemirror"],
  ["@codemirror/view", "codemirror"],
  ["@vue-flow/core", "vue-flow"],
  ["@vue-flow/background", "vue-flow"],
  ["@vue-flow/controls", "vue-flow"],
];

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [vue()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // #2048: the heavy editor/chart/flow libraries used to land in the
    // single initial chunk. Vendor splitting keeps the boot surface small;
    // the async components (#2048) fetch their chunk only when a tab opens.
    rollupOptions: {
      // #2628: QUERYA_PROBE=1 adds the perf-review probe entry (the real
      // App.vue over the dogfood fixture backend) beside the app — the
      // default build keeps the single index.html input.
      input: process.env.QUERYA_PROBE
        ? { index: "index.html", probe: "probe/index.html" }
        : undefined,
      output: {
        // #2272: function form. With the object form the `__vitePreload`
        // helper (virtual module `\0vite/preload-helper.js`, imported by
        // every async boundary) had no home, so rollup hoisted it into the
        // glide chunk and the entry grew a *static*
        // `import{_}from"./glide-…js"` — index.html then modulepreloaded
        // the whole 313 KB glide-data-grid on every boot for one Promise
        // function. An explicit home keeps the boot graph edge-free; glide
        // loads only when a grid tab opens.
        manualChunks(id) {
          if (id.includes("\0vite/preload-helper")) return "preload-helper";
          if (!id.includes("node_modules")) return undefined;
          for (const [pkg, chunk] of VENDOR_PACKAGES) {
            if (id.includes(`node_modules/${pkg}/`)) return chunk;
          }
          return undefined;
        },
      },
    },
  },
}));
