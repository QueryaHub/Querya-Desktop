import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // #2296: the Vue surface (SDUI components, dialogs) mounts in jsdom —
  // before this the whole surface was gated by vue-tsc only.
  plugins: [vue()],
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
  },
});