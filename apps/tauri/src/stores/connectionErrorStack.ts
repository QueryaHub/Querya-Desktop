/**
 * #2655: the connection-error stack's logic — pure so the dedup key and the
 * stack cap are testable without mounting the store.
 *
 * The bug: every failed connect/refresh mounted another floating panel at
 * its own content size, scattered over the window. The contract here:
 * ONE entry per (connection, error) — a repeat refresh pushes nothing —
 * and the renderer shows at most CAP of them plus a «+N» fold.
 */

export type ConnectionErrorEntry = {
  /** Dedup key: connection + message. A repeat attempt lands on the same
   * key and is dropped instead of multiplying instances. */
  key: string;
  connectionId: string;
  name: string;
  message: string;
};

/** Max entries rendered before the «+N» fold (#2655 checklist). */
export const CONNECTION_ERROR_STACK_CAP = 3;

export function connectionErrorKey(connectionId: string, message: string): string {
  return `${connectionId} ${message}`;
}

/** Push unless the (connection, error) key is already on the stack. */
export function pushUnique(
  list: readonly ConnectionErrorEntry[],
  entry: ConnectionErrorEntry,
): readonly ConnectionErrorEntry[] {
  return list.some((e) => e.key === entry.key) ? list : [...list, entry];
}

/** Drop one connection's entries — a successful connect dismisses them. */
export function withoutConnection(
  list: readonly ConnectionErrorEntry[],
  connectionId: string,
): readonly ConnectionErrorEntry[] {
  return list.filter((e) => e.connectionId !== connectionId);
}

/** The visible slice and the folded remainder for the «+N» chip. */
export function splitVisible(
  list: readonly ConnectionErrorEntry[],
  cap: number = CONNECTION_ERROR_STACK_CAP,
): { visible: readonly ConnectionErrorEntry[]; overflow: number } {
  return { visible: list.slice(0, cap), overflow: Math.max(0, list.length - cap) };
}