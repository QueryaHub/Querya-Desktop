//! #2655: the stack logic — the dedup key (connection + error) and the
//! cap that folds the remainder into «+N». Pure functions, no mount.
import { describe, expect, it } from "vitest";
import {
  CONNECTION_ERROR_STACK_CAP,
  connectionErrorKey,
  entryBelongsTo,
  pushUnique,
  splitVisible,
  withoutConnection,
  type ConnectionErrorEntry,
} from "./connectionErrorStack";

function entry(
  connectionId: string,
  message: string,
  name = connectionId,
): ConnectionErrorEntry {
  return {
    key: connectionErrorKey(connectionId, message),
    connectionId,
    name,
    message,
  };
}

describe("connectionErrorStack — dedup (#2655)", () => {
  it("a repeat attempt of the same (connection, error) pushes nothing", () => {
    const once = pushUnique([], entry("pg1", "Could not connect: refused"));
    const twice = pushUnique(once, entry("pg1", "Could not connect: refused"));
    expect(twice).toHaveLength(1);
    expect(twice[0]).toBe(once[0]); // the very same entry — no new instance
  });

  it("a different error on the same connection is a new entry", () => {
    const list = pushUnique(
      pushUnique([], entry("pg1", "refused")),
      entry("pg1", "auth failed"),
    );
    expect(list).toHaveLength(2);
  });

  it("the same error on a different connection is its own entry", () => {
    const list = pushUnique(
      pushUnique([], entry("pg1", "refused")),
      entry("pg2", "refused"),
    );
    expect(list).toHaveLength(2);
  });

  it("a first-connect failure (no id) and its reconnect failure are ONE entry", () => {
    // Security review, stale-identity-mapping: the first failure pushes
    // under connectionId === name (no profile id yet); the reconnect
    // failure must not add a second card for the same error.
    const first = entry("pg1", "refused", "prod");
    const list = pushUnique(
      pushUnique([], { ...first, connectionId: "prod" }),
      first,
    );
    expect(list).toHaveLength(1);
  });
});

describe("connectionErrorStack — entryBelongsTo (#2655 review)", () => {
  it("matches the id-keyed entry of a reconnect failure", () => {
    const e = entry("pg1", "refused");
    expect(entryBelongsTo(e, "pg1", "c1")).toBe(true);
  });

  it("matches the name-keyed entry of a first-connect failure", () => {
    const e = { ...entry("pg1", "refused", "prod"), connectionId: "prod" };
    expect(entryBelongsTo(e, "pg1", "prod")).toBe(true);
  });

  it("leaves a same-named sibling's own entries on the stack", () => {
    const sibling = { ...entry("pg2", "refused", "prod"), connectionId: "pg2" };
    expect(entryBelongsTo(sibling, "pg1", "prod")).toBe(false);
  });
});

describe("connectionErrorStack — stack cap (#2655)", () => {
  it("caps at 3 visible and reports the rest for the «+N» fold", () => {
    expect(CONNECTION_ERROR_STACK_CAP).toBe(3);
    const five = [1, 2, 3, 4, 5].map((n) => entry(`c${n}`, `err ${n}`));
    const { visible, overflow } = splitVisible(five);
    expect(visible).toHaveLength(3);
    expect(overflow).toBe(2);
    expect(visible.map((e) => e.connectionId)).toEqual(["c1", "c2", "c3"]);
  });

  it("a short stack folds nothing", () => {
    const { visible, overflow } = splitVisible([entry("c1", "err")]);
    expect(visible).toHaveLength(1);
    expect(overflow).toBe(0);
  });
});

describe("connectionErrorStack — dismiss on success (#2655)", () => {
  it("withoutConnection drops only that connection's entries", () => {
    const list = pushUnique(
      pushUnique(pushUnique([], entry("pg1", "refused")), entry("pg2", "refused")),
      entry("pg1", "auth failed"),
    );
    expect(list).toHaveLength(3);
    const next = withoutConnection(list, "pg1");
    expect(next.map((e) => e.connectionId)).toEqual(["pg2"]);
  });
});