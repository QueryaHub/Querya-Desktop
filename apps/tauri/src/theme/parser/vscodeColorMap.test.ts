/**
 * Port of `test/core/theme/parser/vscode_color_map_test.dart` (#2383), plus
 * the Done-when diagnostics: "N of 17 mapped", unknown keys ignored, a bad
 * value skipping exactly one key.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { parseVsCodeColor } from "./color";
import { buildQueryaThemeFromVsCodeManifest } from "./queryaThemeFromVsCode";
import { queryaThemeDarkDefault } from "./queryaTheme";
import {
  formatVsCodeColorMappingDiagnostic,
  kSupportedVsCodeColorKeys,
  kVsCodeColorMap,
  type VsCodeColorMappingDiagnostic,
} from "./vscodeColorMap";
import { VsCodeThemeManifest } from "./vscodeThemeManifest";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("kVsCodeColorMap", () => {
  it("documents every mapped key in the supported list", () => {
    for (const key of Object.keys(kVsCodeColorMap)) {
      expect(kSupportedVsCodeColorKeys).toContain(key);
    }
  });

  it("is the verified 17-key map", () => {
    expect(kSupportedVsCodeColorKeys).toHaveLength(17);
    expect(Object.keys(kVsCodeColorMap)).toHaveLength(17);
  });
});

describe("buildQueryaThemeFromVsCodeManifest", () => {
  it("dark_subset fixture maps workbench and editor", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(
      fixture("dark_subset.json"),
    );
    const theme = buildQueryaThemeFromVsCodeManifest(manifest);

    expect(manifest.isDark).toBe(true);
    expect(theme.brightness).toBe("dark");
    expect(theme.workbench.editorBackground).toBe(0xff1e1e1e);
    expect(theme.workbench.sidebarBackground).toBe(0xff252526);
    expect(theme.editor.foreground).toBe(0xffd4d4d4);
    expect(theme.workbench.canvas).toBe(0xff007acc);
    expect(theme.workbench.accent).toBe(0xff007fd4);
    expect(theme.workbench.gitModified).toBe(0xffe2c08d);
    expect(theme.workbench.gitUntracked).toBe(0xff73c991);
    expect(theme.colors.foreground).toBe(0xffd4d4d4);
    expect(theme.editor.background).toBe(0xff1e1e1e);
  });

  it("editor.selectionBackground maps to editor.selection", () => {
    const src = `{
  "type": "dark",
  "colors": {
    "editor.selectionBackground": "#123456"
  }
}`;
    const manifest = VsCodeThemeManifest.fromJsonString(src);
    const theme = buildQueryaThemeFromVsCodeManifest(manifest);
    expect(theme.editor.selection).toBe(0xff123456);
  });

  it("light_subset fixture uses light brightness", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(
      fixture("light_subset.json"),
    );
    const theme = buildQueryaThemeFromVsCodeManifest(manifest);

    expect(manifest.isLight).toBe(true);
    expect(theme.brightness).toBe("light");
    expect(theme.workbench.editorBackground).toBe(0xffffffff);
    expect(theme.workbench.sidebarBackground).toBe(0xfff3f3f3);
    // `input.background` and `panel.background` both map to surface; last wins.
    expect(theme.workbench.surface).toBe(0xffffffff);
  });

  it("unknown keys are reported and defaults kept for unmapped tokens", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(
      fixture("with_unknown_keys.json"),
    );
    const unknown: string[] = [];
    const theme = buildQueryaThemeFromVsCodeManifest(manifest, {
      onUnknownColorKey: (key) => unknown.push(key),
    });

    expect(unknown).toContain("titleBar.activeBackground");
    expect(unknown).toContain("workbench.colorCustomizations.unsupported");
    expect(theme.workbench.editorBackground).toBe(0xff2d2d30);
    expect(theme.workbench.destructive).toBe(
      queryaThemeDarkDefault.workbench.destructive,
    );
  });

  it("missing keys fall back to the dark default", () => {
    const src = `{
  "type": "dark",
  "colors": {
    "editor.background": "#111111"
  }
}`;
    const manifest = VsCodeThemeManifest.fromJsonString(src);
    const theme = buildQueryaThemeFromVsCodeManifest(manifest);

    expect(theme.workbench.editorBackground).toBe(0xff111111);
    expect(theme.workbench.accent).toBe(queryaThemeDarkDefault.workbench.accent);
  });

  it("a bad value skips exactly one key", () => {
    const src = `{
  "type": "dark",
  "colors": {
    "editor.background": "#111111",
    "sideBar.background": "not-a-color",
    "statusBar.background": "#222222"
  }
}`;
    const manifest = VsCodeThemeManifest.fromJsonString(src);
    const invalid: string[] = [];
    const theme = buildQueryaThemeFromVsCodeManifest(manifest, {
      onInvalidColorKey: (key) => invalid.push(key),
    });

    expect(invalid).toEqual(["sideBar.background"]);
    expect(theme.workbench.editorBackground).toBe(0xff111111);
    // The sibling keys still map; the bad key keeps its preset value.
    expect(theme.workbench.canvas).toBe(0xff222222);
    expect(theme.workbench.sidebarBackground).toBe(
      queryaThemeDarkDefault.workbench.sidebarBackground,
    );
  });

  it("reports the N of 17 mapped diagnostic", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(
      fixture("dark_subset.json"),
    );
    let diagnostic: VsCodeColorMappingDiagnostic | null = null;
    buildQueryaThemeFromVsCodeManifest(manifest, {
      onDiagnostic: (d) => {
        diagnostic = d;
      },
    });

    expect(diagnostic).not.toBeNull();
    const d = diagnostic!;
    expect(d.mappedCount).toBe(8);
    expect(d.totalKeys).toBe(17);
    expect(d.mappedKeys).toEqual([
      "editor.background",
      "editor.foreground",
      "sideBar.background",
      "sideBar.foreground",
      "statusBar.background",
      "focusBorder",
      "gitDecoration.modifiedResourceForeground",
      "gitDecoration.untrackedResourceForeground",
    ]);
    expect(d.unknownKeys).toEqual([]);
    expect(d.invalidEntries).toEqual([]);
    expect(formatVsCodeColorMappingDiagnostic(d)).toBe("8 of 17 mapped");
  });

  it("counts unknown and invalid entries apart from mapped", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(
      fixture("with_unknown_keys.json"),
    );
    let diagnostic: VsCodeColorMappingDiagnostic | null = null;
    buildQueryaThemeFromVsCodeManifest(manifest, {
      onDiagnostic: (d) => {
        diagnostic = d;
      },
    });

    const d = diagnostic!;
    // Only `editor.background` is a supported key with a valid value.
    expect(d.mappedCount).toBe(1);
    expect(d.mappedKeys).toEqual(["editor.background"]);
    expect(d.unknownKeys).toEqual([
      "workbench.colorCustomizations.unsupported",
      "titleBar.activeBackground",
    ]);
    expect(formatVsCodeColorMappingDiagnostic(d)).toBe("1 of 17 mapped");
  });

  it("list.hoverBackground maps to the color scheme accent", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(`{
  "type": "dark",
  "colors": { "list.hoverBackground": "#ff2a6d22" }
}`);
    const theme = buildQueryaThemeFromVsCodeManifest(manifest);
    expect(theme.colors.accent).toBe(parseVsCodeColor("#ff2a6d22"));
  });
});