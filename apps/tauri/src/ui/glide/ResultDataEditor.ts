import {
  createElement,
  useCallback,
  useMemo,
  useRef,
  type ReactElement,
} from "react";
import {
  DataEditor,
  GridCellKind,
  type EditableGridCell,
  type GridCell,
  type Item,
  type Theme,
} from "@glideapps/glide-data-grid";
import type { StagedCellStatus, StagedRowStatus } from "../../staging/buffer";
import { sizeGlideColumns } from "./columnWidths";

export type ResultDataEditorProps = {
  columns: string[];
  /** Display rows (effective / query). */
  rows: unknown[][];
  width: number;
  height: number;
  /** Querya workbench → Glide theme (dark/light). */
  theme: Partial<Theme>;
  /** When true, cells are editable and dirty markers apply. */
  editable?: boolean;
  cellStatus?: (row: number, col: number) => StagedCellStatus;
  rowStatus?: (row: number) => StagedRowStatus;
  onCellEdited?: (row: number, col: number, value: string) => void;
  /** Fired when the user activates a row (click). */
  onRowActivated?: (row: number) => void;
};

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

const KEYBINDINGS = { search: true } as const;

export function ResultDataEditor(props: ResultDataEditorProps): ReactElement {
  const {
    columns,
    rows,
    width,
    height,
    theme,
    editable = false,
    cellStatus,
    rowStatus,
    onCellEdited,
    onRowActivated,
  } = props;

  // ResultGrid re-creates these closures every render (per streamed chunk);
  // refs keep the paint callbacks stable across renders without going stale
  // (#2050).
  const cellStatusRef = useRef(cellStatus);
  cellStatusRef.current = cellStatus;
  const rowStatusRef = useRef(rowStatus);
  rowStatusRef.current = rowStatus;

  // `rows` is the durable in-place buffer — identity is stable while
  // streaming fills it, so a `[columns, rows, width]` memo would size the
  // grid from headers alone and never invalidate (#2044). The length dep
  // is the streaming signal: batches grow the buffer; resets replace it
  // (identity change); staging paths hand a fresh array every time.
  const gridColumns = useMemo(
    () => sizeGlideColumns({ columns, rows, viewportWidth: width }),
    [columns, rows, rows.length, width],
  );

  const muted = theme.textMedium ?? theme.textLight ?? "#94a3b8";
  const stripeBg = theme.bgCellMedium;
  const accent = theme.accentColor ?? "#22d3ee";
  const surface = theme.bgCell ?? "#0c0c0c";
  // Glide merges a per-cell themeOverride and re-derives baseFontFull from
  // baseFontStyle, so a weight/style prefix here changes the drawn font.
  const baseFont = theme.baseFontStyle ?? "13px";

  const getCellContent = useCallback(
    ([col, row]: Item): GridCell => {
      const raw = rows[row]?.[col];
      const isNull =
        raw === null ||
        raw === undefined ||
        (typeof raw === "string" && raw === "NULL");
      // One stringify per cell — the old code called cellText twice, so
      // object cells were stringified twice per paint (#2050).
      const text = isNull ? "" : cellText(raw);
      const display = isNull ? "NULL" : text;

      const staged = cellStatusRef.current?.(row, col) === "modified";
      const rowSt = rowStatusRef.current?.(row) ?? "unchanged";
      const themeOverride: Partial<Theme> = {};
      if (isNull) themeOverride.textDark = muted;
      if (staged) {
        themeOverride.bgCell = mixHex(surface, accent, 0.22);
      }
      // Second channel beyond the background tint (#2146): the staging
      // states were colour-only. Bold marks live (new/edited) content,
      // italic marks voided (deleted) rows — both survive greyscale. The
      // row state wins over the cell-level signal.
      if (rowSt === "deleted") {
        themeOverride.textDark = muted;
        themeOverride.bgCell = mixHex(surface, "#ef4444", 0.14);
        themeOverride.baseFontStyle = `italic ${baseFont}`;
      } else if (rowSt === "inserted") {
        themeOverride.bgCell = mixHex(
          staged ? (themeOverride.bgCell as string) || surface : surface,
          "#22c55e",
          0.14,
        );
        themeOverride.baseFontStyle = `bold ${baseFont}`;
      } else if (staged) {
        themeOverride.baseFontStyle = `bold ${baseFont}`;
      }

      return {
        kind: GridCellKind.Text,
        data: text,
        displayData: display,
        allowOverlay: true,
        readonly: !editable,
        themeOverride:
          Object.keys(themeOverride).length > 0 ? themeOverride : undefined,
      };
    },
    // cellStatus/rowStatus arrive through refs — ResultGrid re-creates them
    // every render, and a dep on them rebuilt this callback per chunk
    // (#2050).
    [rows, muted, accent, surface, baseFont, editable],
  );

  const getRowThemeOverride = useCallback(
    (row: number): Partial<Theme> | undefined => {
      const rowSt = rowStatusRef.current?.(row) ?? "unchanged";
      if (rowSt === "deleted") {
        return { bgCell: mixHex(surface, "#ef4444", 0.1) };
      }
      if (rowSt === "inserted") {
        return { bgCell: mixHex(surface, "#22c55e", 0.1) };
      }
      if (rowSt === "modified") {
        return { bgCell: mixHex(surface, accent, 0.08) };
      }
      if (row % 2 === 0 || !stripeBg) return undefined;
      return { bgCell: stripeBg };
    },
    [stripeBg, surface, accent],
  );

  const handleCellEdited = useCallback(
    (cell: Item, newValue: EditableGridCell) => {
      if (!onCellEdited || !editable) return;
      const [col, row] = cell;
      if (newValue.kind !== GridCellKind.Text) return;
      onCellEdited(row, col, newValue.data);
    },
    [onCellEdited, editable],
  );

  const handleCellClicked = useCallback(
    (cell: Item) => {
      onRowActivated?.(cell[1]);
    },
    [onRowActivated],
  );

  return createElement(DataEditor, {
    columns: gridColumns,
    rows: rows.length,
    getCellContent,
    getRowThemeOverride,
    onCellEdited: editable ? handleCellEdited : undefined,
    onCellClicked: handleCellClicked,
    width,
    height,
    theme,
    rowMarkers: "number",
    smoothScrollX: true,
    smoothScrollY: true,
    getCellsForSelection: true,
    keybindings: KEYBINDINGS,
    maxColumnWidth: 600,
    minColumnWidth: 56,
  });
}

const parseRgbCache = new Map<string, [number, number, number] | null>();

function parseRgb(hex: string): [number, number, number] | null {
  const cached = parseRgbCache.get(hex);
  if (cached !== undefined) return cached;
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  const parsed: [number, number, number] | null = m
    ? (() => {
        const n = parseInt(m[1]!, 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      })()
    : null;
  parseRgbCache.set(hex, parsed);
  return parsed;
}

// Theme colours change rarely but rows paint constantly — the per-cell
// regex parse ran on every repaint for the same handful of pairs (#2050).
const mixHexCache = new Map<string, string>();

function mixHex(base: string, overlay: string, alpha: number): string {
  const key = `${base}|${overlay}|${alpha}`;
  const hit = mixHexCache.get(key);
  if (hit !== undefined) return hit;
  const b = parseRgb(base);
  const o = parseRgb(overlay.startsWith("#") ? overlay : `#${overlay}`);
  if (!b || !o) return base;
  const mix = (x: number, y: number) => Math.round(x * (1 - alpha) + y * alpha);
  const r = mix(b[0], o[0]);
  const g = mix(b[1], o[1]);
  const bl = mix(b[2], o[2]);
  const out = `#${((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1)}`;
  mixHexCache.set(key, out);
  return out;
}
