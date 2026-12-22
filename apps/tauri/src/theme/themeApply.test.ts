//! #2439: the workbench half — the loaded theme's tokens become the CSS
//! custom properties (tokens.css presets stay the fallback for unmapped
//! vars), and clearThemeVars hands them back.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { applyThemeVars, clearThemeVars } from "./themeApply";
import { formatVsCodeColor } from "./parser/color";
import { scanThemeFile } from "./parser/themeDefinition";
import { loadThemeFromRaw } from "./parser/themeScan";
import type { QueryaTheme } from "./parser/queryaTheme";

function loadFixture(name: string): QueryaTheme {
  const raw = readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");
  const definition = scanThemeFile(raw, { fileName: name });
  const result = loadThemeFromRaw(raw, definition!);
  expect(result.ok, name).toBe(true);
  return (result as { ok: true; theme: QueryaTheme }).theme;
}

describe("applyThemeVars / clearThemeVars", () => {
  const root = document.documentElement;

  afterEach(() => {
    clearThemeVars();
  });

  it("writes the theme's tokens as CSS vars", () => {
    const theme = loadFixture("querya_custom_dark.json");
    applyThemeVars(theme);
    // The mapped tokens equal the theme's own colors…
    expect(root.style.getPropertyValue("--q-canvas")).toBe(
      formatVsCodeColor(theme.workbench.canvas),
    );
    expect(root.style.getPropertyValue("--q-primary")).toBe(
      formatVsCodeColor(theme.colors.primary),
    );
    expect(root.style.getPropertyValue("--q-sidebar-bg")).toBe(
      formatVsCodeColor(theme.workbench.sidebarBackground),
    );
    expect(root.style.getPropertyValue("--q-editor-bg")).toBe(
      formatVsCodeColor(theme.workbench.editorBackground),
    );
    expect(root.style.getPropertyValue("--q-destructive")).toBe(
      formatVsCodeColor(theme.colors.destructive),
    );
    // …down to the fixture's exact hexes (formatVsCodeColor lowercases).
    expect(root.style.getPropertyValue("--q-canvas")).toBe("#09090b");
    expect(root.style.getPropertyValue("--q-primary")).toBe("#38bdf8");
  });

  it("a VS Code theme's mapped colors ride the same vars", () => {
    const theme = loadFixture("one_dark.json");
    applyThemeVars(theme);
    // sideBar.background is a mapped workbench key (#2383's 17-key map).
    expect(root.style.getPropertyValue("--q-sidebar-bg")).toBe(
      formatVsCodeColor(theme.workbench.sidebarBackground),
    );
    expect(root.style.getPropertyValue("--q-sidebar-bg")).toBe("#21252b");
  });

  it("clearThemeVars drops every override", () => {
    const theme = loadFixture("querya_custom_light.json");
    applyThemeVars(theme);
    clearThemeVars();
    expect(root.style.getPropertyValue("--q-primary")).toBe("");
    expect(root.style.getPropertyValue("--q-canvas")).toBe("");
    expect(root.style.getPropertyValue("--q-sidebar-bg")).toBe("");
  });
});