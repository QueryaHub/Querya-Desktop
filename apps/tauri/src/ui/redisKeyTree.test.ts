//! #2089: the key tree engine — the redis_key_tree_engine.dart port's
//! delimiter splitting, subtree counts, '(empty)' segments and ordering,
//! plus the flatten/expand-all helpers the list windows over.
import { describe, expect, it } from "vitest";
import type { RedisKeyMeta } from "../api/redis";
import {
  buildKeyTree,
  collectFolderPrefixes,
  flattenKeyTreeRows,
} from "./redisKeyTree";

function meta(key: string, keyType = "string"): RedisKeyMeta {
  return { key, keyType, ttl: { kind: "noExpiry" } };
}

const SAMPLE = [
  meta("user:100:profile"),
  meta("user:100:email", "hash"),
  meta("user:200:profile"),
  meta("session:abc"),
  meta("plain"),
];

describe("buildKeyTree (#2089)", () => {
  it("splits keys into folders by the delimiter with counts", () => {
    const tree = buildKeyTree(SAMPLE, ":");
    expect(tree.rootFolders.map((f) => f.name)).toEqual(["session", "user"]);
    expect(tree.rootLeaves.map((l) => l.name)).toEqual(["plain"]);

    const user = tree.rootFolders.find((f) => f.name === "user")!;
    // The count is the SUBTREE total: user:100:* + user:200:*.
    expect(user.totalKeyCount).toBe(3);
    const u100 = user.folders.find((f) => f.name === "100")!;
    expect(u100.fullPrefix).toBe("user:100:");
    expect(u100.totalKeyCount).toBe(2);
    expect(u100.leaves.map((l) => l.name).sort()).toEqual([
      "email",
      "profile",
    ]);
    const u200 = user.folders.find((f) => f.name === "200")!;
    expect(u200.totalKeyCount).toBe(1);
    expect(u200.leaves[0]!.meta.key).toBe("user:200:profile");
  });

  it("renders an empty trailing segment as '(empty)'", () => {
    const tree = buildKeyTree([meta("user:")], ":");
    const user = tree.rootFolders[0]!;
    expect(user.name).toBe("user");
    expect(user.leaves[0]!.name).toBe("(empty)");
    expect(user.totalKeyCount).toBe(1);
  });

  it("sorts folders and leaves case-insensitively", () => {
    const tree = buildKeyTree(
      [meta("Zebra:1"), meta("apple:1"), meta("Monkey:1"), meta("Banana"), meta("aardvark")],
      ":",
    );
    // 'Banana'/'aardvark' carry no delimiter — they are root leaves;
    // the folders sort case-insensitively among themselves.
    expect(tree.rootFolders.map((f) => f.name)).toEqual([
      "apple",
      "Monkey",
      "Zebra",
    ]);
    expect(tree.rootLeaves.map((l) => l.name)).toEqual(["aardvark", "Banana"]);
  });

  it("tie-breaks collator-equal names by code unit, not scan order", () => {
    // Base sensitivity ranks "cafe" === "café"; without the code-unit
    // fallback the output would ride the engine's scan order (input
    // lists café FIRST here).
    const tree = buildKeyTree([meta("café:1"), meta("cafe:1")], ":");
    expect(tree.rootFolders.map((f) => f.name)).toEqual(["cafe", "café"]);
  });

  it("an empty delimiter places every key at the root", () => {
    const tree = buildKeyTree([meta("b:1"), meta("a:1")], "");
    expect(tree.rootFolders).toEqual([]);
    expect(tree.rootLeaves.map((l) => l.name)).toEqual(["a:1", "b:1"]);
  });

  it("multi-character delimiters split on the whole separator", () => {
    const tree = buildKeyTree([meta("user::100::profile")], "::");
    expect(tree.rootFolders.map((f) => f.name)).toEqual(["user"]);
    expect(tree.rootFolders[0]!.folders.map((f) => f.name)).toEqual(["100"]);
    // The leaf belongs to the innermost folder, not its parent.
    expect(tree.rootFolders[0]!.folders[0]!.leaves.map((l) => l.name)).toEqual(
      ["profile"],
    );
  });
});

describe("collectFolderPrefixes / flattenKeyTreeRows (#2089)", () => {
  const tree = buildKeyTree(SAMPLE, ":");

  it("collects every folder prefix for the expand-all set", () => {
    expect([...collectFolderPrefixes(tree.rootFolders)].sort()).toEqual([
      "session:",
      "user:",
      "user:100:",
      "user:200:",
    ]);
  });

  it("collapsed folders hide their children; expanded ones show them indented", () => {
    const collapsed = flattenKeyTreeRows(tree, new Set());
    expect(collapsed.map((r) => r.id)).toEqual([
      "folder:session:",
      "folder:user:",
      "leaf:plain",
    ]);
    expect(collapsed.every((r) => r.depth === 0)).toBe(true);

    const expanded = flattenKeyTreeRows(tree, collectFolderPrefixes(
      tree.rootFolders,
    ));
    expect(expanded.map((r) => r.id)).toEqual([
      "folder:session:",
      "leaf:session:abc",
      "folder:user:",
      "folder:user:100:",
      "leaf:user:100:email",
      "leaf:user:100:profile",
      "folder:user:200:",
      "leaf:user:200:profile",
      "leaf:plain",
    ]);
    const user100 = expanded.find((r) => r.id === "folder:user:100:")!;
    const nestedLeaf = expanded.find((r) => r.id === "leaf:user:100:email")!;
    expect(user100.depth).toBe(1);
    expect(nestedLeaf.depth).toBe(2);
    expect(user100.kind === "folder" && user100.expanded).toBe(true);
  });

  it("row ids are kind-namespaced — a trailing-empty key never collides", () => {
    // 'user:' makes the leaf's full key equal its parent folder's
    // prefix; the v-for keys must stay distinct (review round).
    const collision = buildKeyTree([meta("user:"), meta("user:x")], ":");
    const rows = flattenKeyTreeRows(
      collision,
      collectFolderPrefixes(collision.rootFolders),
    );
    const ids = rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("folder:user:");
    expect(ids).toContain("leaf:user:");
  });
});