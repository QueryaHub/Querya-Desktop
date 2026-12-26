import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import {
  DataEditor,
  GridCellKind,
  getMiddleCenterBias,
  type BooleanCell,
  type CellClickedEventArgs,
  type DataEditorRef,
  type EditableGridCell,
  type GridCell,
  type GridSelection,
  type Item,
  type Theme,
} from "@glideapps/glide-data-grid";
import type { StagedCellStatus, StagedRowStatus } from "../../staging/buffer";
import {
  COLUMN_WIDTH_SAMPLE_ROWS,
  sizeGlideColumns,
} from "./columnWidths";
import { damagedCells } from "./gridDamage";
import {
  BOOLEAN_MAX_SIZE,
  booleanCellFor,
  pasteBooleanValue,
} from "./booleanCells";
import { cellText, type SelectionRect } from "./gridCalc";
import type { GridSortOrder } from "./gridSorting";
import {
  buildQueryaGridPalette,
  type GridPalette,
  withAlpha,
} from "./queryaGlideTheme";

type ResultDataEditorProps = {
  columns: string[];
  /** Display rows (effective / query). */
  rows: unknown[][];
  width: number;
  height: number;
  /** Querya workbench → Glide theme (dark/light). */
  theme: Partial<Theme>;
  /** Resolved canvas colours for the staging/selection paint channels. */
  palette?: GridPalette;
  /** When true, cells are editable and dirty markers apply. */
  editable?: boolean;
  cellStatus?: (row: number, col: number) => StagedCellStatus;
  rowStatus?: (row: number) => StagedRowStatus;
  /** `null` value = set the cell NULL (BooleanEmpty checkbox cleared). */
  onCellEdited?: (row: number, col: number, value: string | null) => void;
  /** Fired when the user activates a row (click). */
  onRowActivated?: (row: number) => void;
  /** #2086: the cell inspector opens on cell activation (Space / Enter /
   * double click) — Flutter `grid_view_builder` Space/Ctrl+I parity. */
  onCellInspect?: (row: number, col: number) => void;
  /** #2083: the selected rects (drag range + ctrl-click stack), feeding
   * the calc-bar footer — Flutter `onSelectionValuesChanged` parity.
   * #2713 f3: the rect list is forwarded WITHOUT extracting — the
   * cellText materialisation rides ResultGrid's 60 ms stats debounce, so
   * a drag stops paying Σ(steps × selected cells) of extraction. */
  onSelectionRectsChanged?: (rects: readonly SelectionRect[]) => void;
  /** Flutter parity (#2064): the sorted column draws its title + arrow. */
  sortColumn?: number | null;
  sortOrder?: GridSortOrder | null;
  onSortHeaderClicked?: (col: number) => void;
};

const KEYBINDINGS = { search: true } as const;

/** Flutter `ResultGridMetrics` (grid_column_sizer.dart). */
const ROW_HEIGHT = 36;
const HEADER_HEIGHT = 36;
const MIN_COLUMN_WIDTH = 56;
/** Flutter clamps manual resize / auto-fit at `maxColumnWidth * 3`. */
const MAX_COLUMN_WIDTH = 840;
/** `_TriangleCornerPainter` — the staged-cell corner marker. */
const TRIANGLE = 6;
/** Flutter `selectionEdge` — the selection frame width. */
const FRAME_WIDTH = 1.5;
/** Flutter `Icons.arrow_upward_rounded, size: 14`. */
const SORT_ARROW_SIZE = 14;
/** Gap between the sorted title and its arrow (Flutter `Gap(4)`). */
const SORT_ARROW_GAP = 4;

type Rect = { x: number; y: number; width: number; height: number };

/**
 * The draw callbacks type `theme` as `Theme`, but Glide passes the realized
 * `FullTheme` (font shorthands resolved). `getMiddleCenterBias` needs the
 * realized form.
 */
type RealizedTheme = Parameters<typeof getMiddleCenterBias>[1];

/** Flutter `Icons.arrow_upward_rounded` as a canvas path, flipped for desc. */
function drawSortArrow(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  pointingDown: boolean,
): void {
  const s = size / 2;
  const headH = size * 0.45;
  const shaftW = size * 0.18;
  ctx.save();
  ctx.translate(cx, cy);
  if (pointingDown) ctx.scale(1, -1);
  ctx.beginPath();
  ctx.moveTo(0, -s);
  ctx.lineTo(s, -s + headH);
  ctx.lineTo(shaftW, -s + headH);
  ctx.lineTo(shaftW, s);
  ctx.lineTo(-shaftW, s);
  ctx.lineTo(-shaftW, -s + headH);
  ctx.lineTo(-s, -s + headH);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function ResultDataEditor(props: ResultDataEditorProps): ReactElement {
  const {
    columns,
    rows,
    width,
    height,
    theme,
    palette: paletteProp,
    editable = false,
    cellStatus,
    rowStatus,
    onCellEdited,
    onRowActivated,
    onCellInspect,
    onSelectionRectsChanged,
    sortColumn = null,
    sortOrder = null,
    onSortHeaderClicked,
  } = props;

  const palette = paletteProp ?? buildQueryaGridPalette();

  // Glide blits the previous frame unless cells are explicitly damaged: a
  // content-only change (staging edit, sort reorder, revert) produces no
  // damage of its own, so the canvas keeps painting the old buffer. The
  // imperative `updateCells` is Glide's invalidation hook — fire it for the
  // whole grid whenever the row buffer is swapped (#2064). In-place streaming
  // keeps the array identity and grows `rows.length`, which Glide repaints
  // itself, so this effect stays idle for streamed batches.
  const editorRef = useRef<DataEditorRef | null>(null);
  const skipFirstRepaint = useRef(true);
  // #2283: the previous row buffer, for the identity diff below — a
  // staged edit replaces exactly the edited row arrays, so the damage
  // covers those rows instead of the whole grid.
  const prevRowsRef = useRef<unknown[][] | null>(null);
  useEffect(() => {
    const prev = prevRowsRef.current;
    prevRowsRef.current = rows;
    if (skipFirstRepaint.current) {
      skipFirstRepaint.current = false;
      return;
    }
    const editor = editorRef.current;
    if (!editor || rows.length === 0 || columns.length === 0) return;
    const cells = damagedCells(prev, rows, columns.length);
    if (cells.length === 0) return;
    editor.updateCells(cells);
  }, [rows, columns.length]);

  // ResultGrid re-creates these closures every render (per streamed chunk);
  // refs keep the paint callbacks stable across renders without going stale
  // (#2050).
  const cellStatusRef = useRef(cellStatus);
  cellStatusRef.current = cellStatus;
  const rowStatusRef = useRef(rowStatus);
  rowStatusRef.current = rowStatus;

  // Selection is tracked so `drawCell` can paint the Flutter-style 1.5px
  // frame around the selected range (Glide itself paints the fill only).
  const [gridSelection, setGridSelection] = useState<GridSelection | undefined>(
    undefined,
  );
  const selectionRef = useRef(gridSelection);
  selectionRef.current = gridSelection;

  const cellInspectRef = useRef(onCellInspect);
  cellInspectRef.current = onCellInspect;

  // #2083: the selection callback is held through a ref so
  // `handleGridSelectionChange` stays identity-stable like the paint
  // callbacks above (#2050). #2713 f3: the rects are forwarded as-is —
  // the extraction reads the row buffer on the ResultGrid side.
  const selectionRectsRef = useRef(onSelectionRectsChanged);
  selectionRectsRef.current = onSelectionRectsChanged;

  // Manual resize / auto-fit widths, keyed by column index and invalidated
  // when the column set changes (a new query resets user sizes, mirroring
  // Flutter's `_userHasResized = false` on columns change).
  const colSig = columns.join("\u001f");
  const [resizedCols, setResizedCols] = useState<{
    sig: string;
    widths: Map<number, number>;
  }>({ sig: "", widths: new Map() });
  const widthOverrides =
    resizedCols.sig === colSig ? resizedCols.widths : EMPTY_WIDTHS;
  const anyResized = widthOverrides.size > 0;

  // `rows` is the durable in-place buffer — identity is stable while
  // streaming fills it, so a `[columns, rows, width]` memo would size the
  // grid from headers alone and never invalidate (#2044). The length dep
  // is the streaming signal: batches grow the buffer; resets replace it
  // (identity change); staging paths hand a fresh array every time.
  // #2283: widths sample only the first N rows (COLUMN_WIDTH_SAMPLE_ROWS)
  // — the memo keeps its `rows.length` streaming dep (#2044), but the
  // cellChars pass re-runs only when that sample actually changed:
  // streamed chunks past the sample window hit the cache.
  const sizedCacheRef = useRef<{
    sig: string;
    sample: unknown[][];
    sized: { id: string; title: string; width: number; grow: number }[];
  } | null>(null);
  const gridColumns = useMemo(() => {
    const withOverrides = (
      sized: { id: string; title: string; width: number; grow: number }[],
    ) =>
      sized.map((c, i) => {
        const w = widthOverrides.get(i);
        // A user resize stops the spare-width distribution entirely
        // (Flutter `_userHasResized`).
        if (w !== undefined) return { ...c, width: w, grow: 0 };
        return anyResized ? { ...c, grow: 0 } : c;
      });
    const sample = rows.slice(0, COLUMN_WIDTH_SAMPLE_ROWS);
    const sig = `${columns.join("\u001f")}|${width}`;
    const cache = sizedCacheRef.current;
    if (
      cache !== null &&
      cache.sig === sig &&
      cache.sample.length === sample.length &&
      cache.sample.every((r, i) => r === sample[i])
    ) {
      return withOverrides(cache.sized);
    }
    const sized = sizeGlideColumns({ columns, rows, viewportWidth: width });
    sizedCacheRef.current = { sig, sample, sized };
    return withOverrides(sized);
  }, [columns, rows, rows.length, width, widthOverrides, anyResized]);

  const handleColumnResize = useCallback(
    (_col: unknown, newSize: number, colIndex: number) => {
      const clamped = Math.min(
        MAX_COLUMN_WIDTH,
        Math.max(MIN_COLUMN_WIDTH, Math.round(newSize)),
      );
      setResizedCols((prev) => {
        const base =
          prev.sig === colSig ? prev.widths : new Map<number, number>();
        const next = new Map(base);
        next.set(colIndex, clamped);
        return { sig: colSig, widths: next };
      });
    },
    [colSig],
  );

  const stripeBg = theme.bgCellMedium;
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
      // #2705: the clean cell (the majority of a painted grid) allocates
      // NOTHING — no empty themeOverride object, no Object.keys probe.
      // Flutter `_CellLook.style` colour: deleted > NULL > foreground;
      // `_CellLook.decoration` priority: selected (painted by Glide from
      // accentLight) > deleted row > modified cell > inserted row > zebra.
      // The alpha tints blend over the row/canvas base in Glide's theme
      // merge — same layers Flutter composites.
      let override: Partial<Theme> | undefined;
      if (rowSt === "deleted" || isNull || staged || rowSt === "inserted") {
        const themeOverride: Partial<Theme> = {};
        // The TWO priority chains of the original, kept apart (a NULL cell
        // of a staged edit takes the muted text AND the staged tint):
        // `_CellLook.style` — deleted > NULL; `_CellLook.decoration` —
        // deleted row > modified cell > inserted row.
        if (rowSt === "deleted") {
          themeOverride.textDark = withAlpha(palette.destructive, 0.7);
          themeOverride.bgCell = withAlpha(palette.destructive, 0.08);
        } else {
          if (isNull) themeOverride.textDark = withAlpha(palette.mutedFg, 0.5);
          if (staged) themeOverride.bgCell = withAlpha(palette.primary, 0.14);
          else if (rowSt === "inserted")
            themeOverride.bgCell = withAlpha(palette.primary, 0.08);
        }
        // Italic marks NULL (Flutter FontStyle.italic); the deleted-row
        // line-through is painted in `drawCellDeco` — the canvas font
        // shorthand has no decoration.
        if (isNull) {
          themeOverride.baseFontStyle = `italic ${baseFont}`;
        }
        override = themeOverride;
      }

      // #2599: is_*/has_*/can_* columns with 0/1-shaped values render as a
      // boolean checkbox instead of raw 1/0; NULL and non-0/1 values (and
      // every other column) keep the text cell below. The checkbox reuses
      // the same themeOverride + copyData so staging/deleted tints and the
      // clipboard raw value survive the cell-kind switch.
      const boolCell = isNull
        ? null
        : booleanCellFor(columns[col] ?? "", raw, editable);
      if (boolCell) {
        return { ...boolCell, copyData: text, themeOverride: override };
      }

      return {
        kind: GridCellKind.Text,
        data: text,
        displayData: display,
        allowOverlay: true,
        readonly: !editable,
        themeOverride: override,
      };
    },
    // cellStatus/rowStatus arrive through refs — ResultGrid re-creates them
    // every render, and a dep on them rebuilt this callback per chunk
    // (#2050).
    [rows, columns, palette, baseFont, editable],
  );

  const getRowThemeOverride = useCallback(
    (row: number): Partial<Theme> | undefined => {
      // Odd-row zebra only (Flutter `striped: !isEven`); the staging and
      // selection channels are cell-level themeOverrides above.
      if (row % 2 === 0 || !stripeBg) return undefined;
      return { bgCell: stripeBg };
    },
    [stripeBg],
  );

  /**
   * Paint channels Glide's theme cannot express: the deleted-row
   * line-through (canvas fonts have no decoration), the 6×6 staged-cell
   * corner triangle and the 1.5px selection frame — Flutter
   * `_GridCell.build` / `selectionEdge` parity (#2064).
   */
  const drawCellDeco = useCallback(
    (
      args: {
        ctx: CanvasRenderingContext2D;
        cell: GridCell;
        theme: Theme;
        rect: Rect;
        col: number;
        row: number;
      },
      drawContent: () => void,
    ) => {
      drawContent();
      const { ctx, rect, theme: cellTheme } = args;
      const { row, col } = args;

      if (rowStatusRef.current?.(row) === "deleted") {
        const padX = cellTheme.cellHorizontalPadding;
        let startX = rect.x + padX;
        let strikeW = 0;
        if (args.cell.kind === GridCellKind.Boolean) {
          // BooleanCell has no displayData — strike the checkbox square
          // itself: the same expression glide's getSquareWidth uses on the
          // cell's own maxSize (centre-aligned, #2599).
          const boxW = Math.min(
            (args.cell as BooleanCell).maxSize ?? BOOLEAN_MAX_SIZE,
            rect.height - cellTheme.cellVerticalPadding * 2,
          );
          startX = Math.floor(rect.x + rect.width / 2) - boxW / 2;
          strikeW = boxW;
        } else {
          const displayData = (args.cell as { displayData?: unknown })
            .displayData;
          if (typeof displayData === "string") {
            strikeW = Math.min(
              ctx.measureText(displayData).width,
              rect.width - padX * 2,
            );
          }
        }
        if (strikeW > 0) {
          const bias = getMiddleCenterBias(ctx, cellTheme as RealizedTheme);
          const y = rect.y + rect.height / 2 + bias;
          ctx.save();
          // The merged cell theme already carries destructive@0.7.
          ctx.strokeStyle = cellTheme.textDark;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(startX + 0.5, y);
          ctx.lineTo(startX + 0.5 + strikeW, y);
          ctx.stroke();
          ctx.restore();
        }
      }

      if (cellStatusRef.current?.(row, col) === "modified") {
        ctx.save();
        ctx.fillStyle = palette.primary;
        ctx.beginPath();
        ctx.moveTo(rect.x + rect.width - TRIANGLE, rect.y);
        ctx.lineTo(rect.x + rect.width, rect.y);
        ctx.lineTo(rect.x + rect.width, rect.y + TRIANGLE);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      const sel = selectionRef.current?.current;
      if (sel !== undefined) {
        const rects: readonly Rect[] = [sel.range, ...sel.rangeStack];
        ctx.save();
        ctx.strokeStyle = cellTheme.accentColor;
        ctx.lineWidth = FRAME_WIDTH;
        ctx.beginPath();
        for (const r of rects) {
          if (
            col < r.x ||
            col >= r.x + r.width ||
            row < r.y ||
            row >= r.y + r.height
          ) {
            continue;
          }
          const x0 = rect.x;
          const x1 = rect.x + rect.width;
          const y0 = rect.y;
          const y1 = rect.y + rect.height;
          if (row === r.y) {
            ctx.moveTo(x0, y0);
            ctx.lineTo(x1, y0);
          }
          if (row === r.y + r.height - 1) {
            ctx.moveTo(x0, y1);
            ctx.lineTo(x1, y1);
          }
          if (col === r.x) {
            ctx.moveTo(x0, y0);
            ctx.lineTo(x0, y1);
          }
          if (col === r.x + r.width - 1) {
            ctx.moveTo(x1, y0);
            ctx.lineTo(x1, y1);
          }
        }
        ctx.stroke();
        ctx.restore();
      }
    },
    [palette],
  );

  /**
   * The sorted column paints its title in primary with the sort arrow
   * (Flutter `_HeaderCell`: `isSorted ? colors.primary : colors.foreground`
   * + `arrow_upward_rounded`, rotated for descending). Every other header
   * keeps Glide's default drawing.
   */
  const drawHeaderDeco = useCallback(
    (
      args: {
        ctx: CanvasRenderingContext2D;
        column: { title?: string };
        columnIndex: number;
        theme: Theme;
        rect: Rect;
      },
      drawContent: () => void,
    ) => {
      const isSorted =
        sortColumn != null &&
        sortColumn === args.columnIndex &&
        sortOrder != null &&
        typeof args.column.title === "string";
      if (!isSorted) {
        drawContent();
        return;
      }
      const { ctx, theme: headerTheme, rect } = args;
      const xPad = headerTheme.cellHorizontalPadding;
      const bias = getMiddleCenterBias(ctx, headerTheme as RealizedTheme);
      const baselineY = rect.y + rect.height / 2 + bias;
      ctx.save();
      ctx.fillStyle = headerTheme.accentColor;
      const title = args.column.title as string;
      ctx.fillText(title, rect.x + xPad, baselineY);
      const titleW = ctx.measureText(title).width;
      drawSortArrow(
        ctx,
        rect.x + xPad + titleW + SORT_ARROW_GAP + SORT_ARROW_SIZE / 2,
        rect.y + rect.height / 2,
        SORT_ARROW_SIZE,
        sortOrder === "descending",
      );
      ctx.restore();
    },
    [sortColumn, sortOrder],
  );

  /**
   * #2599: paste vocabulary normaliser — the grid copies boolean cells in
   * their raw "1"/"0" form (copyData), while Glide's boolean onPaste only
   * knows "true"/"false"; without this, copy→paste between boolean cells
   * would land on BooleanEmpty.
   */
  const coercePasteValue = useCallback(
    (val: string, cell: GridCell): GridCell | undefined => {
      if (cell.kind !== GridCellKind.Boolean) return undefined;
      const data = pasteBooleanValue(val);
      // Junk token → the unchanged cell (a no-op): glide's renderer
      // onPaste would otherwise map junk to BooleanEmpty and the edit
      // would clobber the value with NULL (#2599 review).
      if (data === undefined) return { ...(cell as BooleanCell) };
      return { ...(cell as BooleanCell), data };
    },
    [],
  );

  const handleCellEdited = useCallback(
    (cell: Item, newValue: EditableGridCell) => {
      if (!onCellEdited || !editable) return;
      const [col, row] = cell;
      if (newValue.kind === GridCellKind.Boolean) {
        // #2599: a toggled boolean stores back as its SQLite raw 0/1 form;
        // BooleanEmpty (null — only reachable by pasting empty text) clears
        // the cell to NULL; indeterminate (undefined) is a no-op.
        const data = newValue.data;
        if (data === undefined) return;
        onCellEdited(row, col, data === null ? null : data ? "1" : "0");
        return;
      }
      if (newValue.kind !== GridCellKind.Text) return;
      onCellEdited(row, col, newValue.data);
    },
    [onCellEdited, editable],
  );

  const handleCellClicked = useCallback(
    (cell: Item, event: CellClickedEventArgs) => {
      onRowActivated?.(cell[1]);
      // #2863: a double click is the inspect gesture. preventDefault sets
      // glide's isPrevented, which gates the activation switch — without
      // it the same mouseup fires onCellActivated AND reselect(), opening
      // the autofocus overlay editor behind the inspector's scrim. The
      // slow second click keeps activating (edit = explicit gesture).
      if (event.isDoubleClick === true) {
        event.preventDefault();
        cellInspectRef.current?.(cell[1], cell[0]);
      }
    },
    [onRowActivated],
  );

  const handleGridSelectionChange = useCallback((next: GridSelection) => {
    setGridSelection(next);
    // #2083: Flutter `_dispatchSelectionValues` parity — every selected
    // rect (drag range + ctrl-click stack) feeds the calc bar.
    // #2713 f3: forward the rects; ResultGrid's 60 ms stats timer runs
    // the extraction once per settle instead of per drag step.
    const cur = next.current;
    selectionRectsRef.current?.(cur ? [cur.range, ...cur.rangeStack] : []);
  }, []);

  const handleHeaderClicked = useCallback(
    (colIndex: number) => {
      onSortHeaderClicked?.(colIndex);
    },
    [onSortHeaderClicked],
  );

  return createElement(DataEditor, {
    ref: editorRef,
    columns: gridColumns,
    rows: rows.length,
    getCellContent,
    getRowThemeOverride,
    drawCell: drawCellDeco,
    drawHeader: drawHeaderDeco,
    onCellEdited: editable ? handleCellEdited : undefined,
    coercePasteValue,
    onCellClicked: handleCellClicked,
    onCellActivated: (cell: Item) => {
      const [col, row] = cell;
      cellInspectRef.current?.(row, col);
    },
    onGridSelectionChange: handleGridSelectionChange,
    gridSelection,
    onColumnResize: handleColumnResize,
    onHeaderClicked: handleHeaderClicked,
    width,
    height,
    theme,
    rowHeight: ROW_HEIGHT,
    headerHeight: HEADER_HEIGHT,
    // Flutter headers carry no selection chrome — the click sorts only.
    columnSelect: "none",
    rowMarkers: "number",
    smoothScrollX: true,
    smoothScrollY: true,
    getCellsForSelection: true,
    keybindings: KEYBINDINGS,
    // Flutter clamps manual resize and auto-fit at `maxColumnWidth * 3`.
    maxColumnWidth: MAX_COLUMN_WIDTH,
    minColumnWidth: MIN_COLUMN_WIDTH,
  });
}

const EMPTY_WIDTHS: ReadonlyMap<number, number> = new Map();
