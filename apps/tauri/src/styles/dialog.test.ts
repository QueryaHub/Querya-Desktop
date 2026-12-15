//! #2583 regression gate: the dialog-chrome `.shell` card rule in
//! dialog.css must stay scoped under `.overlay`. The bare `.shell`
//! selector leaked onto the main window root (App.vue's
//! `<div class="shell" data-testid="main-screen">`), which squeezed the
//! whole UI into a 520px dialog card inside a 1280×800 window.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// import.meta.url URLs are not typed in this tsconfig, so resolve from the
// process cwd (vitest runs in apps/tauri), as parse.test.ts does.
const css = readFileSync(`${process.cwd()}/src/styles/dialog.css`, "utf8");

describe("dialog.css shell chrome (#2583)", () => {
  it("scopes the dialog card rule under .overlay", () => {
    expect(css).toMatch(/\.overlay \.shell\s*\{/);
  });

  it("has no bare top-level .shell selector", () => {
    // A bare `.shell {` at the start of a rule would hit the main shell.
    const bare = css.match(/^\s*\.shell\s*[,{]/m);
    expect(bare).toBeNull();
  });
});