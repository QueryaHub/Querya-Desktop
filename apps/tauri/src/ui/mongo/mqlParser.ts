//! The MQL statement parser (#2091) — a port of Flutter's
//! `lib/features/mongodb/mql_parser.dart`: the same grammar (shell-style
//! `db.<collection>.find(...)` chains, relaxed JS object literals, direct
//! command JSON) and the same error strings, so the console's error
//! surface reads like the Flutter one.
//!
//! The parsed statement crosses to the executor as JSON
//! (`api/mongo.ts`'s `mongoExecuteMql`); Rust mirrors
//! `mongo_query_executor.dart`.
//!
//! Differences the JS platform forces, each noted at its site:
//! - `ObjectId(...)` / `ISODate(...)` / `NumberLong(...)` normalize to the
//!   wire's Extended-JSON tags — the BSON conversion happens Rust-side, so
//!   the tags ARE the scalars here (Flutter's `_bsonScalars` step is
//!   `Bson::try_from` instead).
//! - A number past JS's safe-integer range rides as a `{"$numberLong": …}`
//!   string instead of a bare number, or the low digits die in the float
//!   before Rust sees it — the #2090 wire contract's own reason for
//!   tagging Int64.

/** `MqlMethod`'s wire form — camelCase like `mql_parser.dart`'s enum. */
export type MqlMethodName =
  | "find"
  | "findOne"
  | "count"
  | "countDocuments"
  | "aggregate"
  | "insertOne"
  | "insertMany"
  | "updateOne"
  | "updateMany"
  | "deleteOne"
  | "deleteMany"
  | "drop"
  | "stats"
  | "runCommand"
  | "getCollectionNames"
  | "unknown";

/** `MqlCommand` — the parsed statement. Every field the Dart model carries,
 * null where Dart carries null; `upsert` stays false (the Dart parser
 * never sets it either). */
export type MqlCommand = {
  method: MqlMethodName;
  collection: string | null;
  filter: Record<string, unknown> | null;
  projection: Record<string, unknown> | null;
  sort: Record<string, unknown> | null;
  limit: number | null;
  skip: number | null;
  pipeline: Record<string, unknown>[] | null;
  document: Record<string, unknown> | null;
  documents: Record<string, unknown>[] | null;
  update: Record<string, unknown> | null;
  upsert: boolean;
  commandMap: Record<string, unknown> | null;
  rawText: string;
};

/** A grammar/refusal error — Flutter's `FormatException` stand-in. The
 * console's error surface shows `message` verbatim, so the strings below
 * are the Dart ones. */
export class MqlParseError extends Error {}

const OID_HEX = /^[0-9a-fA-F]{24}$/;
const INTEGER = /^-?\d+$/;

function commandOf(
  method: MqlMethodName,
  rawText: string,
  patch: Partial<MqlCommand> = {},
): MqlCommand {
  return {
    method,
    collection: null,
    filter: null,
    projection: null,
    sort: null,
    limit: null,
    skip: null,
    pipeline: null,
    document: null,
    documents: null,
    update: null,
    upsert: false,
    commandMap: null,
    rawText,
    ...patch,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decodes every argument as relaxed JSON — `_parseArgumentsList`. */
function parseArgumentsList(argsText: string): unknown[] {
  const trimmed = argsText.trim();
  if (trimmed === "") return [];
  return splitTopLevelArguments(trimmed).map((arg) => parseValue(arg.trim()));
}

/** Parses a raw MQL query string into a [`MqlCommand`] — `MqlParser.parse`.
 * `defaultCollection` is the explorer's selection: a bare pipeline array
 * (`[ { $match: … } ]`) runs against it, Flutter parity. */
export function parseMql(
  input: string,
  defaultCollection?: string | null,
): MqlCommand {
  let text = input.trim();
  if (text.endsWith(";")) text = text.slice(0, -1).trim();

  if (text === "") throw new MqlParseError("Query cannot be empty");

  // Direct JSON object (e.g. `{ "ping": 1 }` or `{ "find": "coll" }`)
  if (text.startsWith("{")) {
    const decoded = parseValue(text);
    if (isRecord(decoded)) {
      if (typeof decoded.find === "string") {
        return commandOf("find", input, {
          collection: decoded.find,
          filter: isRecord(decoded.filter) ? decoded.filter : null,
          sort: isRecord(decoded.sort) ? decoded.sort : null,
          limit:
            typeof decoded.limit === "number"
              ? Math.trunc(decoded.limit)
              : null,
          skip:
            typeof decoded.skip === "number" ? Math.trunc(decoded.skip) : null,
        });
      }
      return commandOf("runCommand", input, { commandMap: decoded });
    }
  }

  // Direct aggregation pipeline array: `[ { "$match": ... } ]`
  if (text.startsWith("[")) {
    const decoded = parseValue(text);
    if (Array.isArray(decoded)) {
      return commandOf("aggregate", input, {
        collection: defaultCollection ?? null,
        pipeline: decoded.filter(isRecord),
      });
    }
  }

  // Remove leading `db.` if present
  if (text.startsWith("db.")) text = text.slice(3).trim();

  // `runCommand(...)`
  if (text.startsWith("runCommand(")) {
    const argText = extractFirstCallArguments(text, "runCommand");
    const arg = parseValue(argText);
    if (!isRecord(arg)) {
      throw new MqlParseError("runCommand argument must be a document");
    }
    return commandOf("runCommand", input, { commandMap: arg });
  }

  // `getCollectionNames()`
  if (text === "getCollectionNames()" || text === "getCollectionNames") {
    return commandOf("getCollectionNames", input);
  }

  // Collection-level call: `<collection>.<method>(...)`
  const dotIndex = text.indexOf(".");
  if (dotIndex === -1) throw new MqlParseError(`Invalid query format: ${input}`);

  const collectionName = text.slice(0, dotIndex).trim();
  const remainingCalls = text.slice(dotIndex + 1).trim();
  return parseCollectionChain(collectionName, remainingCalls, input);
}

type CallInfo = { name: string; argumentsText: string };

/** `_parseCollectionChain` — the primary call plus its `.sort()/.limit()/…`
 * chain. */
function parseCollectionChain(
  collectionName: string,
  chainText: string,
  rawText: string,
): MqlCommand {
  const calls = splitMethodChain(chainText);
  if (calls.length === 0) {
    throw new MqlParseError(`No method called on collection "${collectionName}"`);
  }

  const primaryCall = calls[0]!;
  const methodName = primaryCall.name;
  let method: MqlMethodName;
  switch (methodName) {
    case "find":
    case "findOne":
    case "count":
    case "countDocuments":
    case "aggregate":
    case "insertOne":
    case "insertMany":
    case "updateOne":
    case "updateMany":
    case "deleteOne":
    case "deleteMany":
    case "drop":
    case "stats":
      method = methodName as MqlMethodName;
      break;
    default:
      throw new MqlParseError(`Unsupported collection method: ${methodName}`);
  }

  const parsedArgs = parseArgumentsList(primaryCall.argumentsText);

  let filter: Record<string, unknown> | null = null;
  let projection: Record<string, unknown> | null = null;
  let sort: Record<string, unknown> | null = null;
  let limit: number | null = null;
  let skip: number | null = null;
  let pipeline: Record<string, unknown>[] | null = null;
  let document: Record<string, unknown> | null = null;
  let documents: Record<string, unknown>[] | null = null;
  let update: Record<string, unknown> | null = null;

  switch (method) {
    case "find":
      if (isRecord(parsedArgs[0])) filter = parsedArgs[0];
      if (parsedArgs.length > 1 && isRecord(parsedArgs[1])) {
        projection = parsedArgs[1];
      }
      break;

    case "findOne":
      if (isRecord(parsedArgs[0])) filter = parsedArgs[0];
      if (parsedArgs.length > 1 && isRecord(parsedArgs[1])) {
        projection = parsedArgs[1];
      }
      // Flutter pins findOne's limit at 1.
      limit = 1;
      break;

    case "count":
    case "countDocuments":
      if (isRecord(parsedArgs[0])) filter = parsedArgs[0];
      break;

    case "aggregate":
      pipeline = Array.isArray(parsedArgs[0])
        ? parsedArgs[0].filter(isRecord)
        : [];
      break;

    case "insertOne":
      if (isRecord(parsedArgs[0])) document = parsedArgs[0];
      else throw new MqlParseError("insertOne requires a document argument");
      break;

    case "insertMany":
      if (Array.isArray(parsedArgs[0])) documents = parsedArgs[0].filter(isRecord);
      else throw new MqlParseError("insertMany requires an array of documents");
      break;

    case "updateOne":
    case "updateMany":
      if (
        parsedArgs.length >= 2 &&
        isRecord(parsedArgs[0]) &&
        isRecord(parsedArgs[1])
      ) {
        filter = parsedArgs[0];
        update = parsedArgs[1];
      } else {
        throw new MqlParseError(`${methodName} requires filter and update documents`);
      }
      break;

    case "deleteOne":
    case "deleteMany":
      if (isRecord(parsedArgs[0])) filter = parsedArgs[0];
      else throw new MqlParseError(`${methodName} requires a filter document argument`);
      break;

    default:
      break;
  }

  // Secondary chained methods: .sort(), .limit(), .skip(), .project(),
  // .count() — Flutter's chain loop.
  for (let i = 1; i < calls.length; i++) {
    const call = calls[i]!;
    const chainedArgs = parseArgumentsList(call.argumentsText);
    switch (call.name) {
      case "sort":
        if (isRecord(chainedArgs[0])) sort = chainedArgs[0];
        break;
      case "limit":
        if (typeof chainedArgs[0] === "number") limit = Math.trunc(chainedArgs[0]);
        break;
      case "skip":
        if (typeof chainedArgs[0] === "number") skip = Math.trunc(chainedArgs[0]);
        break;
      case "project":
      case "projection":
        if (isRecord(chainedArgs[0])) projection = chainedArgs[0];
        break;
      case "count":
        method = "count";
        break;
    }
  }

  return commandOf(method, rawText, {
    collection: collectionName,
    filter,
    projection,
    sort,
    limit,
    skip,
    pipeline,
    document,
    documents,
    update,
  });
}

/** `_splitMethodChain` — `find({…}).sort({…})` into calls. */
function splitMethodChain(input: string): CallInfo[] {
  const result: CallInfo[] = [];
  let index = 0;

  while (index < input.length) {
    if (input[index] === ".") index++;
    while (index < input.length && input[index]!.trim() === "") index++;
    if (index >= input.length) break;

    const openParen = input.indexOf("(", index);
    if (openParen === -1) break;

    const methodName = input.slice(index, openParen).trim();
    const closeParen = findMatchingParen(input, openParen);
    if (closeParen === -1) {
      throw new MqlParseError(`Unclosed parenthesis in: ${input}`);
    }

    const argsContent = input.slice(openParen + 1, closeParen).trim();
    result.push({ name: methodName, argumentsText: argsContent });
    index = closeParen + 1;
  }

  return result;
}

/** `_findMatchingParen` — the `)` closing the `(` at [openIndex], ignoring
 * parens inside string literals. */
function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = openIndex; i < text.length; i++) {
    const char = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** `_extractFirstCallArguments` — the argument text of `name(…)`. */
function extractFirstCallArguments(text: string, methodName: string): string {
  const startIdx = text.indexOf(`${methodName}(`);
  if (startIdx === -1) return "";
  const openParen = startIdx + methodName.length;
  const closeParen = findMatchingParen(text, openParen);
  if (closeParen === -1) return "";
  return text.slice(openParen + 1, closeParen).trim();
}

/** `_splitTopLevelArguments` — splits on commas outside brackets/strings,
 * keeping the escape characters like Dart does. */
function splitTopLevelArguments(text: string): string[] {
  const result: string[] = [];
  const buffer: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (escaped) {
      buffer.push(char);
      escaped = false;
      continue;
    }
    if (char === "\\") {
      buffer.push(char);
      escaped = true;
      continue;
    }
    if (char === "'" && !inDouble) {
      inSingle = !inSingle;
      buffer.push(char);
      continue;
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      buffer.push(char);
      continue;
    }

    if (!inSingle && !inDouble) {
      if (char === "{" || char === "[" || char === "(") {
        depth++;
      } else if (char === "}" || char === "]" || char === ")") {
        depth--;
      } else if (char === "," && depth === 0) {
        result.push(buffer.join(""));
        buffer.length = 0;
        continue;
      }
    }

    buffer.push(char);
  }

  if (buffer.length > 0) result.push(buffer.join(""));
  return result;
}

/* ─── Relaxed JSON / JS object literal parsing ────────────────────────
 *
 * `_parseRelaxedJson`'s `_bsonScalars` pass has no TS counterpart: the
 * wire tags (`$oid` / `$date` / `$numberLong`) ARE the scalar form here —
 * Rust's `Bson::try_from` converts them. */

function parseValue(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return null;

  // Constructor functions e.g. ObjectId("..."), ISODate("...")
  if (trimmed.startsWith("ObjectId(") && trimmed.endsWith(")")) {
    const hex = stripQuotes(trimmed.slice(9, -1));
    // Dart's `ObjectId.fromHexString` throws on a bad hex string.
    if (!OID_HEX.test(hex)) {
      throw new MqlParseError(`Invalid ObjectId: "${hex}"`);
    }
    return { $oid: hex };
  }
  if (trimmed.startsWith("ISODate(") && trimmed.endsWith(")")) {
    const iso = stripQuotes(trimmed.slice(8, -1));
    return { $date: isoDateTag(iso) };
  }
  if (
    (trimmed.startsWith("NumberLong(") || trimmed.startsWith("NumberInt(")) &&
    trimmed.endsWith(")")
  ) {
    const numStr = stripQuotes(trimmed.slice(trimmed.indexOf("(") + 1, -1));
    if (!INTEGER.test(numStr)) {
      throw new MqlParseError(`Invalid number: ${numStr}`);
    }
    // Past the safe-integer range a bare JS number dies in the float; the
    // wire's own `$numberLong` tag keeps the digits to Rust.
    const parsed = Number(numStr);
    return Math.abs(parsed) > Number.MAX_SAFE_INTEGER
      ? { $numberLong: numStr }
      : parsed;
  }
  if (trimmed.startsWith("RegExp(") && trimmed.endsWith(")")) {
    // #2731: a naive split(",") cut `RegExp("a,b","i")` at the FIRST
    // comma — the pattern kept "^a" and lost the rest. The shared
    // top-level splitter keeps commas inside the quotes intact.
    const args = splitTopLevelArguments(trimmed.slice(7, -1));
    // `RegExp()` — the splitter returns [] for an empty body.
    const pattern = stripQuotes((args[0] ?? "").trim());
    // Dart keeps the pattern and drops the options — the shell's RegExp.
    return { $regularExpression: { pattern, options: "" } };
  }

  // Try standard JSON decode first
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Fallback to relaxed JS object parsing
  }
  return JSON.parse(normalizeJsObject(trimmed)) as unknown;
}

/** `ISODate(...)` as mongosh reads it: a time without a zone is UTC, not
 * the local time a lenient parse would make of it (Flutter `_isoDateUtc`
 * parity) — the wire wants an RFC 3339 zone. Throws on an unparseable
 * date; the standalone-argument branch of `parseValue`. */
function isoDateTag(iso: string): string {
  const trimmed = iso.trim();
  if (Number.isNaN(Date.parse(trimmed))) {
    throw new MqlParseError(`Invalid ISODate: ${iso}`);
  }
  return dateTagOrRaw(iso);
}

/** The object-literal `ISODate(...)` tag: a parseable date is UTC-normalized
 * like Flutter's `_ejsonDate` does to the normalized text; an unparseable
 * one rides as typed (Flutter keeps it a `{"$date": …}` sub-document
 * there, never an error). */
function dateTagOrRaw(iso: string): string {
  const trimmed = iso.trim();
  if (Number.isNaN(Date.parse(trimmed))) return trimmed;
  // Date-only reads as UTC midnight, the way Dart's `DateTime.tryParse`
  // does — and the wire needs the time part.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T00:00:00Z`;
  return /[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed) ? trimmed : `${trimmed}Z`;
}

/** Dart strips every quote character from the constructor's argument
 * (`replaceAll`), not just the delimiters — same here. */
function stripQuotes(text: string): string {
  return text.replace(/['"]/g, "");
}

function isWordChar(c: number): boolean {
  return (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x5f ||
    c === 0x24
  );
}

function isBlank(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function skipBlanks(text: string, i: number): number {
  let at = i;
  while (at < text.length && isBlank(text.charCodeAt(at))) at++;
  return at;
}

/** `_normalizeJsObject` — one pass over a mongosh object literal turning
 * it into JSON (#1513/#1539 parity):
 * - unquoted keys after `{`, `[` or `,` are quoted: `{ foo: 1 }`;
 * - `'single'` and `"double"` strings become JSON strings, with their
 *   JavaScript escapes decoded;
 * - outside strings only: `ObjectId("hex")` → `{"$oid":"hex"}`,
 *   `ISODate("...")` → `{"$date":"..."}`, `NumberLong(n)` / `NumberInt(n)`
 *   → `n`. */
function normalizeJsObject(input: string): string {
  let out = "";
  const n = input.length;
  let i = 0;
  let prev = -1; // the last non-blank code unit written
  while (i < n) {
    const c = input.charCodeAt(i);
    if (c === 0x22 || c === 0x27) {
      const str = scanJsString(input, i);
      if (str === null) {
        // Unterminated: left as typed, for JSON.parse to report.
        out += input.slice(i);
        break;
      }
      out += JSON.stringify(str.value);
      prev = 0x22;
      i = str.end;
      continue;
    }
    if (isWordChar(c)) {
      let j = i + 1;
      while (j < n && isWordChar(input.charCodeAt(j))) j++;
      const word = input.slice(i, j);
      const call = scanBsonCall(input, word, j);
      if (call !== null) {
        out += call.json;
        prev = 0x7d;
        i = call.end;
        continue;
      }
      const next = skipBlanks(input, j);
      const isKey =
        (prev === 0x7b || prev === 0x5b || prev === 0x2c) &&
        next < n &&
        input.charCodeAt(next) === 0x3a;
      out += isKey ? `"${word}"` : word;
      prev = word.charCodeAt(word.length - 1);
      i = j;
      continue;
    }
    out += input[i];
    if (!isBlank(c)) prev = c;
    i++;
  }
  return out;
}

/** `_scanJsString` — the JS string literal opening at [start]: its value
 * with the escapes decoded, and the offset after the closing quote. Null
 * when it is never closed. */
function scanJsString(
  text: string,
  start: number,
): { value: string; end: number } | null {
  const quote = text.charCodeAt(start);
  let value = "";
  let i = start + 1;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === quote) return { value, end: i + 1 };
    if (c !== 0x5c || i + 1 >= text.length) {
      value += text[i];
      i++;
      continue;
    }
    const e = text.charCodeAt(i + 1);
    i += 2;
    switch (e) {
      case 0x6e: // n
        value += "\n";
        break;
      case 0x74: // t
        value += "\t";
        break;
      case 0x72: // r
        value += "\r";
        break;
      case 0x62: // b
        value += "\b";
        break;
      case 0x66: // f
        value += "\f";
        break;
      case 0x76: // v
        value += "\v";
        break;
      case 0x30: // \0 — only when no digit follows, else the letter itself
        if (i >= text.length || !isDigit(text.charCodeAt(i))) value += "\0";
        else value += "0";
        break;
      case 0x78:
      case 0x75: {
        // x, u escapes — \u{…} braces included.
        const braced = e === 0x75 && i < text.length && text.charCodeAt(i) === 0x7b;
        const close = braced ? text.indexOf("}", i) : -1;
        const from = braced ? i + 1 : i;
        const to = braced ? close : i + (e === 0x78 ? 2 : 4);
        const hex = to > from && to <= text.length ? text.slice(from, to) : "";
        const code =
          hex.length > 0 && Number.isNaN(Number.parseInt(hex, 16))
            ? Number.NaN
            : Number.parseInt(hex, 16);
        if (hex.length === 0 || Number.isNaN(code)) {
          value += String.fromCharCode(e); // not a valid escape: the letter
        } else {
          value += String.fromCharCode(code);
          i = braced ? close + 1 : to;
        }
        break;
      }
      case 0x0d: // line continuation, \r\n or \r
        if (i < text.length && text.charCodeAt(i) === 0x0a) i++;
        break;
      case 0x0a: // line continuation
        break;
      default: // \' \" \\ \/ and any other character stand for themselves
        value += String.fromCharCode(e);
    }
  }
  return null;
}

/** `_scanBsonCall` — `ObjectId(…)` / `ISODate(…)` / `NumberLong(…)` /
 * `NumberInt(…)` right after [word], as its wire JSON and the offset
 * after the `)`. Null when [word] is not one of them or the call does not
 * have the expected argument; the text is then kept as typed. */
function scanBsonCall(
  text: string,
  word: string,
  at: number,
): { json: string; end: number } | null {
  if (
    word !== "ObjectId" &&
    word !== "ISODate" &&
    word !== "NumberLong" &&
    word !== "NumberInt"
  ) {
    return null;
  }
  let i = skipBlanks(text, at);
  if (i >= text.length || text.charCodeAt(i) !== 0x28) return null; // (
  i = skipBlanks(text, i + 1);
  if (i >= text.length) return null;
  let arg: string | null = null;
  const c = text.charCodeAt(i);
  if (c === 0x22 || c === 0x27) {
    const str = scanJsString(text, i);
    if (str === null) return null;
    arg = str.value;
    i = str.end;
  } else if (word.startsWith("Number")) {
    const from = i;
    if (text.charCodeAt(i) === 0x2d) i++; // -
    while (i < text.length && isDigit(text.charCodeAt(i))) i++;
    arg = text.slice(from, i);
  }
  if (arg === null) return null;
  i = skipBlanks(text, i);
  if (i >= text.length || text.charCodeAt(i) !== 0x29) return null; // )
  const end = i + 1;
  if (word === "ObjectId") {
    if (!OID_HEX.test(arg)) return null;
    return { json: JSON.stringify({ $oid: arg }), end };
  }
  if (word === "ISODate") {
    if (arg === "") return null;
    return { json: JSON.stringify({ $date: dateTagOrRaw(arg) }), end };
  }
  if (!INTEGER.test(arg)) return null;
  // Dart writes the bare digits; a long past the safe-integer range needs
  // the wire's tag instead (see `parseValue`).
  const bare = Math.abs(Number(arg)) > Number.MAX_SAFE_INTEGER
    ? JSON.stringify({ $numberLong: arg })
    : arg;
  return { json: bare, end };
}