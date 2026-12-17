//! #2091: the MQL statement parser — the grammar cases Flutter's
//! `mql_parser_test.dart` covers (shell chains, relaxed literals, JSON
//! commands) and the refusal strings the console's error surface shows.
import { describe, expect, it } from "vitest";
import { MqlParseError, parseMql } from "./mqlParser";

const OID = "507f1f77bcf86cd799439011";

function parseError(input: string): string {
  try {
    parseMql(input);
  } catch (err) {
    expect(err).toBeInstanceOf(MqlParseError);
    return (err as Error).message;
  }
  throw new Error(`expected ${JSON.stringify(input)} to fail parsing`);
}

describe("parseMql — collection chains", () => {
  it("parses find with its full chain", () => {
    const command = parseMql(
      `db.users.find({ role: "admin" }).sort({ name: 1 }).limit(5).skip(10).project({ name: 1 });`,
    );
    expect(command.method).toBe("find");
    expect(command.collection).toBe("users");
    expect(command.filter).toEqual({ role: "admin" });
    expect(command.sort).toEqual({ name: 1 });
    expect(command.limit).toBe(5);
    expect(command.skip).toBe(10);
    expect(command.projection).toEqual({ name: 1 });
    // The raw text rides along for the history slot.
    expect(command.rawText).toContain("db.users.find");
  });

  it("parses find's projection argument form", () => {
    const command = parseMql(`users.find({}, { role: 1 })`);
    expect(command.method).toBe("find");
    expect(command.projection).toEqual({ role: 1 });
  });

  it("pins findOne's limit at 1", () => {
    const command = parseMql(`db.users.findOne({ x: 1 })`);
    expect(command.method).toBe("findOne");
    expect(command.limit).toBe(1);
    expect(command.filter).toEqual({ x: 1 });
  });

  it("parses count and the .count() chain flip", () => {
    expect(parseMql(`db.users.count({ a: 1 })`).method).toBe("count");
    expect(parseMql(`db.users.countDocuments({ a: 1 })`).method).toBe(
      "countDocuments",
    );
    const chained = parseMql(`db.users.find({ a: 1 }).count()`);
    expect(chained.method).toBe("count");
    expect(chained.filter).toEqual({ a: 1 });
  });

  it("parses aggregate pipelines, including the bare-array form", () => {
    const command = parseMql(
      `db.users.aggregate([ { $match: { a: 1 } }, { $limit: 2 } ])`,
    );
    expect(command.method).toBe("aggregate");
    expect(command.pipeline).toEqual([{ $match: { a: 1 } }, { $limit: 2 }]);

    // Flutter: a bare pipeline array runs against the default collection.
    const bare = parseMql(`[ { $match: { a: 1 } } ]`, "users");
    expect(bare.method).toBe("aggregate");
    expect(bare.collection).toBe("users");

    expect(parseMql(`db.users.aggregate()`).pipeline).toEqual([]);
  });

  it("parses the write methods", () => {
    const one = parseMql(`db.users.insertOne({ name: "a" })`);
    expect(one.method).toBe("insertOne");
    expect(one.document).toEqual({ name: "a" });

    const many = parseMql(`db.users.insertMany([ { name: "a" }, { name: "b" } ])`);
    expect(many.method).toBe("insertMany");
    expect(many.documents).toEqual([{ name: "a" }, { name: "b" }]);

    const update = parseMql(
      `db.users.updateOne({ name: "a" }, { $set: { score: 1 } })`,
    );
    expect(update.method).toBe("updateOne");
    expect(update.filter).toEqual({ name: "a" });
    expect(update.update).toEqual({ $set: { score: 1 } });

    const updateMany = parseMql(
      `db.users.updateMany({ a: 1 }, { $set: { score: 1 } })`,
    );
    expect(updateMany.method).toBe("updateMany");

    const delOne = parseMql(`db.users.deleteOne({ name: "a" })`);
    expect(delOne.method).toBe("deleteOne");
    expect(delOne.filter).toEqual({ name: "a" });

    const delMany = parseMql(`db.users.deleteMany({})`);
    expect(delMany.method).toBe("deleteMany");
    expect(delMany.filter).toEqual({});

    expect(parseMql(`db.users.drop()`).method).toBe("drop");
    expect(parseMql(`db.users.stats()`).method).toBe("stats");
  });

  it("parses runCommand, getCollectionNames and the JSON forms", () => {
    const shell = parseMql(`db.runCommand({ ping: 1 })`);
    expect(shell.method).toBe("runCommand");
    expect(shell.commandMap).toEqual({ ping: 1 });

    expect(parseMql(`runCommand({ ping: 1 })`).method).toBe("runCommand");
    expect(parseMql(`db.getCollectionNames()`).method).toBe("getCollectionNames");
    expect(parseMql(`getCollectionNames()`).method).toBe("getCollectionNames");

    // `{ "find": "coll", … }` is the shell's find; anything else a command.
    const direct = parseMql(
      `{ "find": "users", "filter": { "a": 1 }, "sort": { "name": 1 }, "limit": 2, "skip": 1 }`,
    );
    expect(direct.method).toBe("find");
    expect(direct.collection).toBe("users");
    expect(direct.filter).toEqual({ a: 1 });
    expect(direct.sort).toEqual({ name: 1 });
    expect(direct.limit).toBe(2);
    expect(direct.skip).toBe(1);

    expect(parseMql(`{ "ping": 1 }`).commandMap).toEqual({ ping: 1 });
    expect(parseMql(`{ "collStats": "users" }`).method).toBe("runCommand");
  });

  it("strips a trailing semicolon and reports the raw text", () => {
    const command = parseMql(`db.users.find({});`);
    expect(command.method).toBe("find");
    expect(command.rawText).toBe(`db.users.find({});`);
  });
});

describe("parseMql — relaxed JS object literals", () => {
  it("quotes unquoted keys and decodes single-quoted strings", () => {
    // `\\'` — the template literal keeps the backslash for the parser's
    // own escape decoding.
    const command = parseMql(`db.users.find({ name: 'an\\'na', "x": 2 })`);
    expect(command.filter).toEqual({ name: "an'na", x: 2 });
  });

  it("decodes JS string escapes", () => {
    const command = parseMql(`db.users.find({ s: 'a\\nb\\tc' })`);
    expect(command.filter).toEqual({ s: "a\nb\tc" });
  });

  it("normalizes the BSON constructor calls to wire tags", () => {
    const command = parseMql(
      `db.users.find({ _id: ObjectId("${OID}"), at: ISODate("2026-08-26T10:30:00Z") })`,
    );
    expect(command.filter).toEqual({
      _id: { $oid: OID },
      at: { $date: "2026-08-26T10:30:00Z" },
    });

    // A zone-less ISODate is UTC (Flutter `_isoDateUtc` parity) — inside an
    // object literal too.
    const naive = parseMql(`db.users.find({ at: ISODate("2026-08-26T10:30:00") })`);
    expect(naive.filter).toEqual({
      at: { $date: "2026-08-26T10:30:00Z" },
    });

    // NumberLong / NumberInt: bare numbers, but a long past the safe-integer
    // range rides the wire's `$numberLong` tag.
    const nums = parseMql(
      `db.users.find({ n: NumberLong(5), big: NumberLong("9223372036854775807") })`,
    );
    expect(nums.filter).toEqual({
      n: 5,
      big: { $numberLong: "9223372036854775807" },
    });
  });

  it("parses standalone constructor arguments", () => {
    expect(parseMql(`runCommand({ x: ObjectId("${OID}") })`).commandMap).toEqual({
      x: { $oid: OID },
    });
    // A standalone `NumberLong(...)` argument is a number (Dart parity).
    expect(parseMql(`db.users.find({}).limit(NumberLong(7))`).limit).toBe(7);
  });

  it("keeps a RegExp pattern whole across its commas (#2731)", () => {
    // The bare-argument path — the same `parseArgumentsList` ride as the
    // `NumberLong(7)` test above (object literals go through the BSON-call
    // scanner, which has no RegExp arm in either app). The naive
    // `slice(7,-1).split(",")` cut at the FIRST comma: the pattern kept
    // `"a` and lost the rest. The shared top-level splitter keeps commas
    // inside the quotes intact; the options stay dropped (Dart parity).
    const command = parseMql(`db.users.find(RegExp("a,b", "i"))`);
    expect(command.filter).toEqual({
      $regularExpression: { pattern: "a,b", options: "" },
    });
    // A single-argument RegExp still parses (the old path's only case).
    const single = parseMql(`db.users.find(RegExp("^querya"))`);
    expect(single.filter).toEqual({
      $regularExpression: { pattern: "^querya", options: "" },
    });
    // An EMPTY body must not crash the non-null consumer: the splitter
    // returns [] for "" and the pattern falls back to "".
    const empty = parseMql(`db.users.find(RegExp())`);
    expect(empty.filter).toEqual({
      $regularExpression: { pattern: "", options: "" },
    });
  });
});

describe("parseMql — refusals (Flutter FormatException strings)", () => {
  it("refuses empty and malformed queries", () => {
    expect(parseError("   ")).toBe("Query cannot be empty");
    expect(parseError("users")).toBe("Invalid query format: users");
    expect(parseError("users.")).toBe('No method called on collection "users"');
    expect(parseError("users.nope({})")).toBe("Unsupported collection method: nope");
    expect(parseError("db.users.find({}).sort(")).toBe(
      "Unclosed parenthesis in: find({}).sort(",
    );
  });

  it("refuses missing or wrong arguments", () => {
    expect(parseError("db.users.insertOne()")).toBe(
      "insertOne requires a document argument",
    );
    expect(parseError("db.users.insertMany({})")).toBe(
      "insertMany requires an array of documents",
    );
    expect(parseError("db.users.updateOne({})")).toBe(
      "updateOne requires filter and update documents",
    );
    expect(parseError("db.users.deleteOne()")).toBe(
      "deleteOne requires a filter document argument",
    );
    expect(parseError("db.runCommand(5)")).toBe(
      "runCommand argument must be a document",
    );
  });

  it("refuses bad standalone constructor values", () => {
    // The standalone-argument branch validates; inside an object literal a
    // bad constructor keeps its text and the JSON parse reports it (Dart
    // parity — `_scanBsonCall` returns null there).
    expect(parseError(`runCommand(ObjectId("nope"))`)).toBe(
      'Invalid ObjectId: "nope"',
    );
    expect(parseError(`runCommand(ISODate("not a date"))`)).toBe(
      "Invalid ISODate: not a date",
    );
    expect(parseError(`db.users.find(NumberLong("1.5"))`)).toBe(
      "Invalid number: 1.5",
    );
  });
});