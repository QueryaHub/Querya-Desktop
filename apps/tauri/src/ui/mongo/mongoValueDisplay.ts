//! Typed display of a MongoDB document value — the Tauri twin of Flutter
//! `mongo_value_display.dart` (#1826) plus the table view's cell formatter
//! (`mongo_documents_table_view.dart`).
//!
//! The wire is **relaxed Extended JSON** (Rust `bson_to_ejson_text`, #2090): a BSON
//! type arrives as its `$`-tagged shape, so an ObjectId is
//! `{"$oid": "…"}` and not the bare hex string that reads like a plain one.
//! Everything here reads that shape.

type Tagged = Record<string, unknown>;

/**
 * The single `$`-key a value carries, or null when it is a plain JSON value.
 * Two keys mean a document that happens to hold `$oid`-like fields, not a
 * tagged scalar.
 */
function ejsonTag(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0].startsWith("$") ? keys[0] : null;
}

function field(value: unknown, tag: string): Tagged | undefined {
  const inner = (value as Tagged)[tag];
  return typeof inner === "object" && inner !== null && !Array.isArray(inner)
    ? (inner as Tagged)
    : undefined;
}

function base64ToHex(b64: string): string {
  const bytes = atob(b64);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes.charCodeAt(i).toString(16).padStart(2, "0");
  }
  return hex;
}

function isoDate(raw: unknown): string {
  // Relaxed EJSON: an RFC-3339 string; a pre-1970 instant rides as millis.
  if (typeof raw === "string") return raw;
  const millis =
    typeof raw === "number"
      ? raw
      : typeof raw === "object" && raw !== null
        ? Number((raw as Tagged).$numberLong)
        : Number.NaN;
  const date = new Date(millis);
  // An out-of-range or non-numeric `$date` would throw out of toISOString —
  // a display string falls back to the raw text instead.
  return Number.isNaN(date.getTime()) ? String(raw) : date.toISOString();
}

/**
 * Whether a value opens a branch in the Tree view: a document or an array.
 * A single `$`-tagged object is a scalar (an ObjectId, a Binary), so it
 * stays a leaf.
 */
export function mongoIsBranch(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return true;
  const keys = Object.keys(value);
  return !(keys.length === 1 && keys[0].startsWith("$"));
}

/**
 * The leaf text of a value, the way the mongo shell writes it —
 * Flutter `mongoValueText` parity: a Binary reads `Binary(0xdeadbeef)`, a
 * regex `/^querya/i`, a Decimal its exact digits (never a JS float).
 */
export function mongoValueText(value: unknown): string {
  if (value === null || value === undefined) return "null";
  const tag = ejsonTag(value);
  switch (tag) {
    case "$oid":
      return String((value as Tagged).$oid);
    case "$date":
      return isoDate((value as Tagged).$date);
    case "$binary": {
      const body = field(value, "$binary");
      return `Binary(0x${base64ToHex(String(body?.base64 ?? ""))})`;
    }
    case "$regularExpression": {
      const re = field(value, "$regularExpression");
      return `/${String(re?.pattern ?? "")}/${String(re?.options ?? "")}`;
    }
    case "$numberDecimal":
    case "$numberLong":
    case "$numberInt":
      return String((value as Tagged)[tag]);
    case "$timestamp": {
      const ts = field(value, "$timestamp");
      return `Timestamp(${String(ts?.t ?? 0)}, ${String(ts?.i ?? 0)})`;
    }
    case "$minKey":
      return "MinKey";
    case "$maxKey":
      return "MaxKey";
    case "$undefined":
      return "undefined";
    default:
      break;
  }
  if (typeof value === "object") return JSON.stringify(value) ?? "";
  return String(value);
}

/**
 * The short type chip of a tree leaf — Flutter `mongoValueTypeChip` parity
 * (`oid` / `date` / `bin` / `regex` / `dec` / `long` / …). A document or an
 * array is a branch here, so it never reaches a leaf; the fallbacks keep a
 * hand-written `$`-tag from rendering as an empty chip.
 */
export function mongoValueTypeChip(value: unknown): string {
  if (value === null || value === undefined) return "null";
  const tag = ejsonTag(value);
  switch (tag) {
    case "$oid":
      return "oid";
    case "$date":
      return "date";
    case "$binary":
      return "bin";
    case "$regularExpression":
      return "regex";
    case "$numberDecimal":
      return "dec";
    case "$numberLong":
      return "long";
    case "$numberInt":
      return "int";
    case "$timestamp":
      return "ts";
    case "$minKey":
    case "$maxKey":
      return "key";
    case "$undefined":
      return "undef";
    default:
      break;
  }
  if (Array.isArray(value)) return "arr";
  switch (typeof value) {
    case "string":
      return "str";
    case "boolean":
      return "bool";
    case "number":
      // JS has one number type; an integral value is what Mongo stored as
      // an int32/int64 (Flutter splits on `int` vs `double`).
      return Number.isInteger(value) ? "int" : "dbl";
    case "object":
      return "doc";
    default:
      return String(tag ?? typeof value);
  }
}

/**
 * One table cell — Flutter `MongoTableGridData._formatCell` parity: a
 * missing field is empty, a nested document/array collapses to its shape
 * (`{ 3 fields }`), an ObjectId shows its hex.
 */
export function mongoCellText(value: unknown, present = true): string {
  if (!present) return "";
  if (value === null || value === undefined) return "NULL";
  const tag = ejsonTag(value);
  if (tag === "$oid") return String((value as Tagged).$oid);
  if (tag === "$date") return isoDate((value as Tagged).$date);
  // Any other `$`-tag is a scalar of some BSON type — its typed text, not a
  // one-field document.
  if (tag !== null) return mongoValueText(value);
  if (Array.isArray(value)) {
    const n = value.length;
    return `[ ${n} ${n === 1 ? "item" : "items"} ]`;
  }
  if (typeof value === "object") {
    const n = Object.keys(value as Tagged).length;
    return `{ ${n} ${n === 1 ? "field" : "fields"} }`;
  }
  return mongoValueText(value);
}

/**
 * The column header's data type — Flutter `_inferType` parity: the first
 * document that holds the key names the column.
 */
export function mongoColumnTypeName(values: unknown[]): string {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const tag = ejsonTag(value);
    if (tag === "$oid") return "ObjectId";
    if (tag === "$date") return "Date";
    if (tag === "$binary") return "Binary";
    if (tag === "$regularExpression") return "Regex";
    if (tag === "$numberDecimal") return "Decimal128";
    if (tag === "$numberLong") return "Long";
    if (Array.isArray(value)) return "Array";
    if (typeof value === "object") return tag === null ? "Object" : "Document";
    switch (typeof value) {
      case "string":
        return "String";
      case "boolean":
        return "Boolean";
      case "number":
        return Number.isInteger(value) ? "Int32" : "Double";
      default:
        return typeof value;
    }
  }
  return "";
}

/**
 * The document's column order — `_id` first, then every other key sorted
 * (Flutter `MongoTableGridData.fromDocuments` parity).
 */
export function mongoColumns(documents: Record<string, unknown>[]): string[] {
  const keys = new Set<string>();
  for (const document of documents) {
    for (const key of Object.keys(document)) keys.add(key);
  }
  const columns = [...keys].sort();
  const withoutId = columns.filter((k) => k !== "_id");
  return keys.has("_id") ? ["_id", ...withoutId] : withoutId;
}