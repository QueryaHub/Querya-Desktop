/**
 * Port of the model half of `test/core/theme/querya_theme_test.dart` (#2383):
 * preset values, copyWith, and the `colorsFromWorkbench` derivation. The
 * `lerp` / material-theme cases are Flutter-only (animation and ThemeData).
 */
import { describe, expect, it } from "vitest";

import {
  colorsFromWorkbench,
  queryaThemeDarkDefault,
  queryaThemeLightDefault,
} from "./queryaTheme";
import {
  queryaAccentCyan,
  queryaBorderSubtle,
  queryaCanvas,
  queryaMutedLabel,
  queryaOnAccent,
  queryaSurface,
} from "./colorTokens";
import { workbenchCopyWith } from "./workbenchTheme";
import { editorCopyWith } from "./editorTheme";
import { legibleSecondaryLabel } from "./contrast";

describe("QueryaWorkbenchTheme presets", () => {
  it("darkDefault matches the QueryaColors tokens", () => {
    const w = queryaThemeDarkDefault.workbench;
    expect(w.canvas).toBe(queryaCanvas);
    expect(w.surface).toBe(queryaSurface);
    expect(w.accent).toBe(queryaAccentCyan);
    expect(w.borderSubtle).toBe(queryaBorderSubtle);
  });

  it("copyWith overrides one field only", () => {
    const w = queryaThemeDarkDefault.workbench;
    const next = workbenchCopyWith(w, { accent: 0xffff0000 });
    expect(next.accent).toBe(0xffff0000);
    expect(next.canvas).toBe(w.canvas);
    expect(next.shadow).toBe(w.shadow);
  });

  it("light preset differs from dark", () => {
    const light = queryaThemeLightDefault;
    const dark = queryaThemeDarkDefault;
    expect(light.colors.background).not.toBe(dark.colors.background);
    expect(light.colors.foreground).not.toBe(dark.colors.foreground);
    expect(light.brightness).toBe("light");
    expect(dark.brightness).toBe("dark");
  });
});

describe("QueryaEditorTheme", () => {
  it("copyWith and field equality", () => {
    const a = queryaThemeDarkDefault.editor;
    const b = editorCopyWith(a, { fontSize: 14 });
    expect(b.fontSize).toBe(14);
    expect(b.foreground).toBe(a.foreground);
    expect(editorCopyWith(b, { fontSize: 13 }).foreground).toBe(a.foreground);
  });

  it("widgetBorder is null by default (falls back to borderSubtle)", () => {
    expect(queryaThemeDarkDefault.editor.widgetBorder).toBeNull();
    expect(queryaThemeLightDefault.editor.widgetBorder).toBeNull();
  });
});

describe("QueryaTheme.colorsFromWorkbench", () => {
  it("uses workbench tokens", () => {
    const w = {
      ...queryaThemeDarkDefault.workbench,
      canvas: 0xff111111,
      surface: 0xff222222,
      sidebarBackground: 0xff111111,
      editorBackground: 0xff222222,
      borderSubtle: 0xff333333,
      accent: 0xff00ffff,
      onAccent: 0xff000000,
      mutedForeground: 0xffaaaaaa,
      destructive: 0xffff0000,
      success: 0xff00ff00,
      warning: 0xffffff00,
      gitModified: 0xffff00ff,
      gitUntracked: 0xff00ff00,
    };
    const cs = colorsFromWorkbench(w, "dark");
    expect(cs.background).toBe(w.canvas);
    expect(cs.primary).toBe(w.accent);
    expect(cs.ring).toBe(w.accent);
    expect(cs.border).toBe(w.borderSubtle);
    expect(cs.destructive).toBe(w.destructive);
    expect(cs.brightness).toBe("dark");
  });

  it("applies the legibleSecondaryLabel fallback for mutedForeground", () => {
    // An unreadable muted label (same tone as the surface) softens to the
    // foreground at alpha 0.72 — the Flutter drift guard.
    const w = { ...queryaThemeDarkDefault.workbench, mutedForeground: 0xff0c0c0c };
    const cs = colorsFromWorkbench(w, "dark");
    const expected = legibleSecondaryLabel({
      candidate: 0xff0c0c0c,
      background: w.surface,
      fallback: 0xfff8fafc,
    });
    expect(cs.mutedForeground).toBe(expected);
    expect((cs.mutedForeground >>> 24) & 0xff).toBe(184);
    // …while the readable preset label survives untouched.
    const preset = colorsFromWorkbench(queryaThemeDarkDefault.workbench, "dark");
    expect(preset.mutedForeground).toBe(queryaMutedLabel);
  });

  it("light derivation uses the light foreground and quiet fills", () => {
    const cs = colorsFromWorkbench(queryaThemeLightDefault.workbench, "light");
    expect(cs.foreground).toBe(0xff0f172a);
    expect(cs.secondary).toBe(0xfff4f4f5);
    expect(cs.muted).toBe(0xfff4f4f5);
    expect(cs.accent).toBe(0xffe4e4e7);
  });

  it("dark derivation uses the dark foreground and quiet fills", () => {
    const cs = colorsFromWorkbench(queryaThemeDarkDefault.workbench, "dark");
    expect(cs.foreground).toBe(0xfff8fafc);
    expect(cs.secondary).toBe(0xff18181b);
    expect(cs.accent).toBe(0xff27272a);
    expect(cs.chart1).toBe(0xff2662d9);
  });

  it("matches the dark and light presets on the untouched workbench", () => {
    const dark = colorsFromWorkbench(queryaThemeDarkDefault.workbench, "dark");
    expect(dark).toEqual(queryaThemeDarkDefault.colors);
    const light = colorsFromWorkbench(queryaThemeLightDefault.workbench, "light");
    expect(light).toEqual(queryaThemeLightDefault.colors);
  });

  it("the preset onAccent text token is the shared ink color", () => {
    expect(queryaThemeDarkDefault.colors.primaryForeground).toBe(queryaOnAccent);
  });
});