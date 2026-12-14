//! #2089: the CLI console's pure logic — the line tokenizer, the
//! dangerous-command check and the completion matchers, all ports of
//! redis_cli_workspace.dart.
import { describe, expect, it } from "vitest";
import {
  checkCliDangerousCommand,
  completeCommandPrefix,
  completeKeyPrefix,
  parseCliCommand,
} from "./redisCli";

describe("parseCliCommand (#2089)", () => {
  it("splits on whitespace", () => {
    expect(parseCliCommand("GET user:1")).toEqual(["GET", "user:1"]);
    expect(parseCliCommand("  MSET   a 1 b 2  ")).toEqual([
      "MSET",
      "a",
      "1",
      "b",
      "2",
    ]);
  });

  it("respects quotes", () => {
    expect(parseCliCommand('SET greeting "hello world"')).toEqual([
      "SET",
      "greeting",
      "hello world",
    ]);
    expect(parseCliCommand("SET a 'two words'")).toEqual(["SET", "a", "two words"]);
  });

  it("honours backslash escapes", () => {
    expect(parseCliCommand('SET a b\\ c')).toEqual(["SET", "a", "b c"]);
    expect(parseCliCommand('SET a \\"quoted\\"')).toEqual(["SET", "a", '"quoted"']);
  });

  it("an empty line parses to no args", () => {
    expect(parseCliCommand("   ")).toEqual([]);
  });

  it("keeps an explicitly quoted empty token (review differential)", () => {
    // `SET a ""` must yield the empty argument — a whitespace gap with
    // an empty buffer cannot otherwise tell `""` from a plain space run.
    expect(parseCliCommand('SET a ""')).toEqual(["SET", "a", ""]);
    expect(parseCliCommand('MSET "" 1 "" 2')).toEqual([
      "MSET",
      "",
      "1",
      "",
      "2",
    ]);
    expect(parseCliCommand("SET a ''")).toEqual(["SET", "a", ""]);
  });
});

describe("checkCliDangerousCommand (#2089)", () => {
  it("flags FLUSHALL / FLUSHDB / SHUTDOWN as critical", () => {
    const flushAll = checkCliDangerousCommand(["FLUSHALL"], 3);
    expect(flushAll?.title).toBe("Critical Destructive Operation");
    expect(flushAll?.message).toContain("every key across all databases");

    const flushDb = checkCliDangerousCommand(["flushdb"], 3);
    expect(flushDb?.message).toContain("db3");

    expect(checkCliDangerousCommand(["SHUTDOWN"], 0)?.title).toBe(
      "Critical Destructive Operation",
    );
  });

  it("flags only wildcard KEYS patterns", () => {
    const keys = checkCliDangerousCommand(["KEYS", "user:*"], 0);
    expect(keys?.title).toBe("Destructive Operation Detected");
    expect(keys?.message).toContain("KEYS user:*");
    // A bare KEYS (pattern defaults to '*') and an exact key both warn:
    // the first because '*' is a wildcard, the second because it isn't.
    expect(checkCliDangerousCommand(["KEYS"], 0)?.message).toContain("KEYS *");
    expect(checkCliDangerousCommand(["KEYS", "user:1"], 0)).toBeNull();
    expect(checkCliDangerousCommand(["KEYS", "user?1"], 0)).not.toBeNull();
  });

  it("a safe command is not dangerous", () => {
    expect(checkCliDangerousCommand(["GET", "user:1"], 0)).toBeNull();
    expect(checkCliDangerousCommand([], 0)).toBeNull();
  });
});

describe("completion matchers (#2089)", () => {
  it("completes command names case-insensitively", () => {
    expect(completeCommandPrefix("DBSI")).toContain("DBSIZE");
    expect(completeCommandPrefix("ge")).toEqual(
      expect.arrayContaining(["GET", "GETBIT", "GETDEL", "GETRANGE", "GETSET"]),
    );
    expect(completeCommandPrefix("ZZZ")).toEqual([]);
  });

  it("completes key names and honours the strip cap", () => {
    const keys = ["user:100", "user:200", "User:300", "session:abc"];
    expect(completeKeyPrefix("user:", keys)).toEqual([
      "user:100",
      "user:200",
      "User:300",
    ]);
    const many = Array.from({ length: 30 }, (_, i) => `k${i}`);
    expect(completeKeyPrefix("k", many)).toHaveLength(15);
    expect(completeKeyPrefix("nope", keys)).toEqual([]);
  });
});