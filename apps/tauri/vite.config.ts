import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// #2272/#2273: vendor→chunk table — same packages, same chunk names as the
// old object-form `manualChunks`, so every listed module keeps its exact
// baseline placement; unlisted modules stay unassigned, as before.
// #2273 adds the vue-runtime rows: unassigned, the runtime was absorbed into
// the vue-flow chunk and kept a static entry edge even with ErdView async.
const VENDOR_PACKAGES: ReadonlyArray<readonly [pkg: string, chunk: string]> = [
  ["vue", "vue"],
  ["@vue/runtime-dom", "vue"],
  ["@vue/runtime-core", "vue"],
  ["@vue/reactivity", "vue"],
  ["@vue/shared", "vue"],
  ["react", "react"],
  ["react-dom", "react"],
  ["@glideapps/glide-data-grid", "glide"],
  // #2734 wave 5: glide's vendor closure + echarts's renderer + react's
  // scheduler — the rollup baseline co-located them into the glide/echarts/
  // react chunks; rolldown's automatic splitting scattered them across the
  // async view chunks and created circular chunk pairs (glide↔ResultGrid),
  // which broke evaluation order (undefined binding at chunk init).
  ["@linaria/core", "glide"],
  ["@linaria/logger", "glide"],
  ["@linaria/react", "glide"],
  ["@linaria/tags", "glide"],
  ["@linaria/utils", "glide"],
  ["@emotion/is-prop-valid", "glide"],
  ["@emotion/memoize", "glide"],
  ["canvas-hypertxt", "glide"],
  ["classnames", "glide"],
  ["marked", "glide"],
  ["prop-types", "glide"],
  ["react-easy-swipe", "glide"],
  ["react-number-format", "glide"],
  ["react-responsive-carousel", "glide"],
  ["lodash", "glide"],
  ["zrender", "echarts"],
  ["scheduler", "react"],
  ["echarts", "echarts"],
  ["@codemirror/commands", "codemirror"],
  ["@codemirror/lang-sql", "codemirror"],
  ["@codemirror/language", "codemirror"],
  ["@codemirror/state", "codemirror"],
  ["@codemirror/view", "codemirror"],
  // #2734 wave 5: the rollup baseline co-located the unlisted codemirror/
  // lezer transitives into the codemirror chunk; rolldown's automatic
  // splitting scattered them into async view chunks (SqlEditor) and dragged
  // that view back into the boot preload closure. Captured explicitly so the
  // codemirror chunk keeps its baseline placement and size.
  ["@codemirror/autocomplete", "codemirror"],
  ["@codemirror/streamparser", "codemirror"],
  ["@lezer/common", "codemirror"],
  ["@lezer/highlight", "codemirror"],
  ["@lezer/lr", "codemirror"],
  // @codemirror/view's runtime deps — unassigned, style-mod landed in the
  // editorHighlightStyle chunk and the codemirror↔editorHighlightStyle
  // chunk pair went circular (StyleModule.newName() undefined at eval).
  ["crelt", "codemirror"],
  ["style-mod", "codemirror"],
  ["w3c-keyname", "codemirror"],
  ["@vue-flow/core", "vue-flow"],
  ["@vue-flow/background", "vue-flow"],
  ["@vue-flow/controls", "vue-flow"],
];

// #2734 wave 5 (vite 8 / rolldown): the table above ships as native
// `codeSplitting.groups` instead of a `manualChunks` function. Rolldown's
// compat layer wraps the function in ONE group with recursive dependency
// capture — glide-data-grid's group dragged react + the `\0vite/preload-helper`
// virtual module into the glide chunk, re-creating the #2272 regression (a
// static entry→glide edge, the 444 KB chunk modulepreloaded on every boot).
// Explicit per-chunk groups + `includeDependenciesRecursively: false` keep the
// rollup-era placement: each group captures only its listed packages, and the
// preload helper keeps its own home chunk (the boot graph stays edge-free).
function vendorGroupRe(pkgs: readonly string[]): RegExp {
  return new RegExp(
    `node_modules/(?:${pkgs
      .map((p) => p.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&"))
      .join("|")})/`,
  );
}
const CHUNK_GROUPS = Object.entries(
  VENDOR_PACKAGES.reduce<Record<string, string[]>>((acc, [pkg, chunk]) => {
    (acc[chunk] ??= []).push(pkg);
    return acc;
  }, {}),
).map(([chunk, pkgs]) => ({ name: chunk, test: vendorGroupRe(pkgs) }));

// #2775: named export — the guard test (src/viteConfig.test.ts) imports the
// chunk table directly; the default keeps vite's own config-file discovery.
export { VENDOR_PACKAGES, CHUNK_GROUPS };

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
      // 3. tell vite to ignore watching `src-tauri`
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
        // #2272: the `__vitePreload` helper (virtual module
        // `\0vite/preload-helper.js`, imported by every async boundary) gets
        // an explicit home chunk — without it the bundler hoisted the helper
        // into the glide chunk and the entry grew a *static* glide import,
        // so index.html modulepreloaded the whole glide-data-grid on every
        // boot for one Promise function. An explicit home keeps the boot
        // graph edge-free; glide loads only when a grid tab opens.
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            // function form: a regex literal with the NUL virtual-module
            // marker would trip no-control-regex; `includes` keeps the exact
            // predicate the old manualChunks function used.
            { name: "preload-helper", test: (id: string) => id.includes("\0vite/preload-helper") },
            ...CHUNK_GROUPS,
          ],
        },
      },
    },
  },
}));
