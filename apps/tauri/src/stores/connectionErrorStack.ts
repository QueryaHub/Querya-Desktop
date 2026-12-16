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
  /** Dedup key: connection identity + message. The identity is the profile
   * id once one exists, the NAME while the first connect has none
   * (connectionId === name there) — so a rename can never orphan a card
   * (security review, stale-identity drift) and a repeat attempt lands on
   * the same key instead of multiplying instances. */
  key: string;
  connectionId: string;
  name: string;
  message: string;
};

/** Max entries rendered before the «+N» fold (#2655 checklist). */
export const CONNECTION_ERROR_STACK_CAP = 3;

export function connectionErrorKey(
  connectionId: string,
  message: string,
): string {
  return `${connectionId} ${message}`;
}

/** Push unless the (connection, error) key is already on the stack. */
export function pushUnique(
  list: readonly ConnectionErrorEntry[],
  entry: ConnectionErrorEntry,
): readonly ConnectionErrorEntry[] {
  return list.some((e) => e.key === entry.key) ? list : [...list, entry];
}

/**
 * Push with identity normalisation: a same-(name, message) entry already
 * on the stack is superseded, so a first-connect failure (name-keyed, no
 * profile id yet) and its later reconnect failure (id-keyed) stay ONE
 * card instead of two (security review, stale-identity mapping).
 */
export function pushSuperseding(
  list: readonly ConnectionErrorEntry[],
  entry: ConnectionErrorEntry,
): readonly ConnectionErrorEntry[] {
  if (list.some((e) => e.key === entry.key)) return list;
  const next = list.filter(
    (e) => !(e.name === entry.name && e.message === entry.message),
  );
  return pushUnique(next, entry);
}

/**
 * Rename migration: a name-keyed entry (first connect, no id yet)
 * follows the row's new name instead of orphaning under the old one.
 */
export function renameInStack(
  list: readonly ConnectionErrorEntry[],
  oldName: string,
  newName: string,
): readonly ConnectionErrorEntry[] {
  return list.map((e) => {
    if (e.name !== oldName) return e;
    const connectionId = e.connectionId === oldName ? newName : e.connectionId;
    return {
      ...e,
      connectionId,
      name: newName,
      key: connectionErrorKey(connectionId, e.message),
    };
  });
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
 * keeps a same-named sibling's own id-keyed entry on the stack — the
 * security review's over-broad-clear. Residual (accepted): a sibling's
 * NAME-KEYED first-connect card is dismissed when either same-named
 * connection connects, because the card is visually shared (name +
 * message) until its identity resolves; the sibling re-pushes on its next
 * failed attempt.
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