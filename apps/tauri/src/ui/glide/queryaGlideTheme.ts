import type { Theme } from "@glideapps/glide-data-grid";

/** Read a Querya CSS token as a concrete color (Glide paints on canvas). */
function cssVar(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const v = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return v || fallback;
}

/** `#rrggbb` → `rgba(r, g, b, alpha)`; anything else passes through. */
export function withAlpha(hexOrCss: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hexOrCss.trim());
  if (!m) return hexOrCss;
  const n = parseInt(m[1]!, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function parseRgb(hexOrCss: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hexOrCss.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Opaque blend of `overlay` onto `base` (Glide needs solid `bgCell`). */
function mixOnto(base: string, overlay: string, alpha: number): string {
  const b = parseRgb(base);
  const o = parseRgb(overlay);
  if (!b || !o) return base;
  const mix = (x: number, y: number) => Math.round(x * (1 - alpha) + y * alpha);
  const r = mix(b[0], o[0]);
  const g = mix(b[1], o[1]);
  const bl = mix(b[2], o[2]);
  return `#${((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1)}`;
}

/**
 * Resolved workbench colours the grid paints with (Flutter `QueryaUiColors`
 * subset). Glide needs solid colours for canvas painting, so `ResultDataEditor`
 * receives these instead of reading CSS vars per cell.
 */
export interface GridPalette {
  primary: string;
  primaryFg: string;
  foreground: string;
  mutedFg: string;
  muted: string;
  canvas: string;
  destructive: string;
  border: string;
}

export function buildQueryaGridPalette(): GridPalette {
  return {
    primary: cssVar("--q-primary", "#22d3ee"),
    primaryFg: cssVar("--q-primary-foreground", "#0a0a0a"),
    foreground: cssVar("--q-foreground", "#f8fafc"),
    mutedFg: cssVar("--q-muted-foreground", "#94a3b8"),
    muted: cssVar("--q-muted", "#18181b"),
    canvas: cssVar("--q-canvas", "#000000"),
    destructive: cssVar("--q-destructive", "#ef4444"),
    border: cssVar("--q-border", "#27272a"),
  };
}

/**
 * Glide theme from Querya workbench tokens — Flutter darkDefault parity
 * (near-black canvas, cyan accent) and lightDefault when `data-theme=light`.
 * Grid chrome values mirror `grid_cell_renderer.dart` /
 * `grid_header_renderer.dart` (#2064): cells sit on the canvas (not the
 * editor surface), zebra is muted@0.12, the header is muted@0.35 with
 * foreground text, cell lines are border@0.3 vertical / @0.15 horizontal and
 * the cell font is mono-first (the mono token carries the CJK tail, #1553).
 */
export function buildQueryaGlideTheme(): Partial<Theme> {
  const fg = cssVar("--q-foreground", "#f8fafc");
  const mutedFg = cssVar("--q-muted-foreground", "#94a3b8");
  const muted = cssVar("--q-muted", "#18181b");
  const canvas = cssVar("--q-canvas", "#000000");
  const border = cssVar("--q-border", "#27272a");
  const primary = cssVar("--q-primary", "#22d3ee");
  const primaryFg = cssVar("--q-primary-foreground", "#0a0a0a");
  const accent = cssVar("--q-accent", "#27272a");
  const mono = cssVar(
    "--q-font-mono",
    '"JetBrains Mono", "SF Mono", ui-monospace, monospace',
  );
  const sans = cssVar(
    "--q-font-sans",
    '"Segoe UI", "SF Pro Text", system-ui, sans-serif',
  );
  // Flutter: scheme.muted @ 0.12 on odd rows, over the canvas. When muted ≈
  // the canvas, blend muted-foreground so the chessboard stays readable.
  const stripeSrc =
    muted.toLowerCase() === canvas.toLowerCase() ? mutedFg : muted;
  const bgCellStriped = mixOnto(canvas, stripeSrc, 0.12);
  // Flutter _HeaderRow: colors.muted @ 0.35 over the grid background.
  const bgHeader = mixOnto(canvas, muted, 0.35);

  return {
    accentColor: primary,
    accentFg: primaryFg,
    // Flutter selection fill: primary @ 0.18 (_CellBackground.selected).
    accentLight: withAlpha(primary, 0.18),
    textDark: fg,
    textMedium: mutedFg,
    textLight: mutedFg,
    textBubble: fg,
    bgIconHeader: mutedFg,
    fgIconHeader: fg,
    // Flutter _HeaderCell: foreground text, primary when sorted (painted per
    // column by the drawHeader callback).
    textHeader: fg,
    textGroupHeader: mutedFg,
    textHeaderSelected: primaryFg,
    bgCell: canvas,
    /** Odd-row zebra fill (consumed by `getRowThemeOverride`). */
    bgCellMedium: bgCellStriped,
    bgHeader,
    bgHeaderHasFocus: accent,
    bgHeaderHovered: accent,
    bgBubble: accent,
    bgBubbleSelected: canvas,
    bgSearchResult: withAlpha(primary, 0.18),
    // Flutter cell decoration: right line border@0.3, bottom line @0.15;
    // header underline border@0.5.
    borderColor: withAlpha(border, 0.3),
    horizontalBorderColor: withAlpha(border, 0.15),
    headerBottomBorderColor: withAlpha(border, 0.5),
    drilldownBorder: "transparent",
    linkColor: primary,
    // Mono-first cell font; the header keeps the sans stack via its own
    // style prefix (Glide realizes `${headerFontStyle} ${fontFamily}`).
    fontFamily: mono,
    headerFontStyle: `600 12px ${sans}`,
    baseFontStyle: "12px",
    markerFontStyle: "10px",
    editorFontSize: "12px",
    cellHorizontalPadding: 10,
    cellVerticalPadding: 4,
    lineHeight: 1.35,
  };
}

/**
 * Fire when `data-theme`/`data-palette` or the OS color-scheme changes
 * (token values update). `data-palette` is the same-mode repaint signal
 * (#2385): a palette override that keeps the mode (dark→dark) leaves
 * `data-theme` untouched, so the canvas consumers would never repaint
 * without watching it too.
 *
 * #2765 (AnimatedQueryaTheme parity): while a `withThemeFade` window is
 * open the repaint lands at the window's END — the canvas consumers read
 * the token vars, which carry their FINAL values from t=0, so an immediate
 * repaint would snap Glide/ECharts to the new palette mid-cross-fade while
 * the DOM chrome still animates. The duration is `--q-theme-dur` (published
 * by withThemeFade before the mutation); unset or 0 → repaint immediately.
 * Rapid changes coalesce into the last window's end (the #1358 final-frame
 * analog SqlEditor carried on its own until now).
 */
export function subscribeThemeChanges(onChange: () => void): () => void {
  const root = document.documentElement;
  let pending: number | undefined;
  const fire = () => {
    const durMs =
      parseFloat(root.style.getPropertyValue("--q-theme-dur")) || 0;
    window.clearTimeout(pending);
    if (durMs <= 0) {
      onChange();
      return;
    }
    pending = window.setTimeout(onChange, durMs);
  };
  const mo = new MutationObserver((mutations) => {
    if (
      mutations.some(
        (m) =>
          m.attributeName === "data-theme" ||
          m.attributeName === "data-palette",
      )
    )
      fire();
  });
  mo.observe(root, {
    attributes: true,
    attributeFilter: ["data-theme", "data-palette"],
  });
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onMq = () => fire();
  mq.addEventListener("change", onMq);
  return () => {
    window.clearTimeout(pending);
    mo.disconnect();
    mq.removeEventListener("change", onMq);
  };
}
