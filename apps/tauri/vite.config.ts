import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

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
      output: {
        manualChunks: {
          react: ["react", "react-dom"],
          glide: ["@glideapps/glide-data-grid"],
          echarts: ["echarts"],
          codemirror: [
            "@codemirror/commands",
            "@codemirror/lang-sql",
            "@codemirror/language",
            "@codemirror/state",
            "@codemirror/view",
          ],
          "vue-flow": [
            "@vue-flow/core",
            "@vue-flow/background",
            "@vue-flow/controls",
          ],
        },
      },
    },
  },
}));
