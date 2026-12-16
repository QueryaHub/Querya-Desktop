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
  /** Dedup key: name + message (the security review's stale-identity
   * mapping: a first-connect failure keys by name because the profile id
   * does not exist yet — re-keying by id instead would let the same
   * failure sit twice, once per identity). A repeat attempt lands on the
   * same key and is dropped instead of multiplying instances. */
  key: string;
  connectionId: string;
  name: string;
  message: string;
};

/** Max entries rendered before the «+N» fold (#2655 checklist). */
export const CONNECTION_ERROR_STACK_CAP = 3;

export function connectionErrorKey(name: string, message: string): string {
  return `${name} ${message}`;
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

/**
 * The two identities a stack entry can carry: the profile id a reconnect
 * failure pushed under, or the NAME a first-connect failure pushed under
 * while no id existed (connectionId === name there). Matching either leg
 * keeps a same-named sibling connection's entry on the stack — the
 * security review's over-broad-clear.
 */
export function entryBelongsTo(
  e: ConnectionErrorEntry,
  connectionId: string,
  name: string,
): boolean {
  return (
    e.connectionId === connectionId ||
    (e.connectionId === name && e.name === name)
  );
}

/** The visible slice and the folded remainder for the «+N» chip. */
export function splitVisible(
  list: readonly ConnectionErrorEntry[],
  cap: number = CONNECTION_ERROR_STACK_CAP,
): { visible: readonly ConnectionErrorEntry[]; overflow: number } {
  return { visible: list.slice(0, cap), overflow: Math.max(0, list.length - cap) };
}