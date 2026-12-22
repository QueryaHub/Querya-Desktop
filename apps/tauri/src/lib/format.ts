/**
 * #2729/i18n — the locale-aware formatters: ONE Intl wrapper per concept
 * instead of a hand-built copy per call site (the `1 rows` / `row(s)` /
 * `${y}-${m}-${d}` classes). Locale #2 changes the `undefined` locale
 * argument here and nowhere else.
 */
import { plural, str, type PluralEntry } from "./strings";

const numberFormat = new Intl.NumberFormat(undefined);

/** "3 rows" / "1 row" — the count + ICU plural as one string. */
export function formatCount(n: number, entry: PluralEntry = str.row): string {
  return `${numberFormat.format(n)} ${plural(entry, n)}`;
}

/** The byte ladder — B whole, KB+ one decimal (the Mongo `sizeFormatted`
 * parity that ConnectionHome's 2-decimals and PgObjectView's MB-2-decimals
 * copies drifted from). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  /* #2686 m9 — the TB cap is DELIBERATE Dart parity: sqlite_overview_tab's
     _formatBytes walks the same unit list, so a petabyte-scale database
     reads "1024.0 TB" on BOTH sides. Extending to PB here would diverge. */
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = bytes;
  let idx = 0;
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(size)} B` : `${size.toFixed(1)} ${units[idx]}`;
}

/** «N pages · X page size» — each value carries its own unit so the
 * Overview card never reads as a broken fraction (#2805, parity with
 * sqlite_overview_tab.dart's formatPagesValue). */
export function formatPagesValue(pageCount: number, pageSize: number): string {
  return `${formatCount(pageCount, str.page)} · ${formatBytes(pageSize)} page size`;
}

/**
 * The house date pattern — local `YYYY-MM-DD HH:mm`, assembled from
 * `formatToParts` so the VALUES are locale-aware while the house pattern
 * stays (the SqlQueryHistoryDialog `_formatWhen` parity, minus the
 * padStart boilerplate). An unparseable stamp renders "" like the copies.
 */
export function formatDate(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const parts = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(t);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
}