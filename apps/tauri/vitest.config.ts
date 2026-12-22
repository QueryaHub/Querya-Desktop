import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // #2296: the Vue surface (SDUI components, dialogs) mounts in jsdom —
  // before this the whole surface was gated by vue-tsc only.
  plugins: [vue()],
  test: {
    environment: "jsdom",
    // #2612: jsdom lacks IntersectionObserver/ResizeObserver — liquid-glass
    // constructs both unconditionally; the stubs must exist for every mount.
    setupFiles: ["src/vitest.setup.ts"],
    include: ["src/**/*.test.ts"],
    server: {
      deps: {
        // #2593: the glass package's entry imports its stylesheet — node's
        // ESM loader cannot, so vitest must inline it through vite's
        // transform pipeline instead of externalizing it.
        // #2622: tauri-plugin-liquid-glass-api@0.1.6's dist/index.js imports
        // "./types" WITHOUT the .js extension — strict node ESM cannot resolve
        // it either, so the wrapper gets the same inline treatment.
        inline: ["@bitoflab/liquid-glass-vue", "tauri-plugin-liquid-glass-api"],
      },
    },
  },
});