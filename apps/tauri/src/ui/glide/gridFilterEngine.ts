/**
 * Client-side quick-filter engine — Flutter `grid_filter_engine.dart` parity
 * (#2084). Evaluates multi-clause expressions (AND / OR / NOT, parentheses,
 * column predicates `col = val`, `col > 10`, `col LIKE '%x%'`,
 * `col IN ('a', 'b')`, `col IS NULL`, `col BETWEEN x AND y`, and free-text
 * substring search) and returns the matching row indices.
 *
 * The engine is a plain module (no DOM, no Vue) so the worker thread can
 * import it: `filterRowIndicesAdaptive` runs the evaluation synchronously
 * below the worker gate and offloads to a Web Worker at or above it — the
 * Flutter `foundation.compute` isolate threshold parity.
 */

/** #2713 f2 — the worker gate counts CELLS (rows × cols), not rows: the
 * structuredClone cost is measured per cell (~18–20 ms per 100k cells at
 * 5k×20, gridRenderPerf.bench), while the sync free-text worst case is
 * ~3.4 ms per 100k cells — below the gate the clone outweighs the
 * offload, so small payloads stay on the main thread. 200k cells = 10k
 * rows at the audit's 20-column shape (the issue's 10–15k-row window,
 * generalised across column counts). */
export const kFilterWorkerCellThreshold = 200_000;

// -----------------------------------------------------------------------------
// Cell coercion — the staging buffer's `rowsToStrings` semantics (NULL →
// "NULL"), shared by the lazy-baseline materialisation and the filter so a
// query row and an edited row read identically.
// -----------------------------------------------------------------------------

export function cellToText(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

// -----------------------------------------------------------------------------
// Lexer
// -----------------------------------------------------------------------------

enum TokenType {
  AND = "and",
  OR = "or",
  NOT = "not",
  LPAREN = "lparen",
  RPAREN = "rparen",
  PREDICATE = "predicate",
  TEXT = "text",
}

interface FilterToken {
  type: TokenType;
  value: string;
  predicate?: PredicateNode;
}

const AND_RE = /\bAND\b|&&/i;
const OR_RE = /\bOR\b|\|\|/i;
const NOT_RE = /\bNOT\b|!/i;
const IS_NULL_RE = /^IS\s+(NOT\s+)?NULL\b/i;
const IN_RE = /^(NOT\s+)?IN\s*\(/i;
const BETWEEN_RE = /^BETWEEN\s+/i;
const AND_KW_RE = /^AND\s+/i;
const LIKE_RE = /^(NOT\s+)?(ILIKE|LIKE)\s+/i;
const COMPARISON_RE = /^(>=|<=|!=|<>|==|=|>|<|:)/;
/* #2686 m8 — a bare CJK (or any non-ASCII) column name must parse as an
   identifier, not degrade to free text: \w is ASCII-only, so the class
   also accepts every non-ASCII code point (BMP range keeps the UTF-16
   index math of matchAt intact — surrogate halves each match once). */
const IDENTIFIER_RE = /^[a-zA-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*/;

/* #2723 — the sticky variants used to be recompiled per matchAt call (the
   tokenize loop calls it per input position). Compiled once per source
   regex; the callers all pass module-level constants, and the lastIndex
   rewrite keeps a shared instance safe single-threaded. */
const stickyCache = new WeakMap<RegExp, RegExp>();

/**
 * Prefix-anchored match at [start] — the Dart `matchAsPrefix` parity.
 * The regexes carry no `^`; `lastIndex` positions the search so the
 * `\b` boundary sees the real preceding character (a slice would drop it).
 */
function matchAt(re: RegExp, input: string, start: number): RegExpExecArray | null {
  // `lastIndex` positions the search; `y` (sticky) anchors the match to
  // that offset — a plain exec would let a `\b`-leading regex find a later
  // occurrence. The source's `^` is dropped: with sticky it would fight
  // the offset (caret matches only index 0).
  let sticky = stickyCache.get(re);
  if (sticky == null) {
    sticky = new RegExp(re.source.replace(/^\^/, ""), re.flags + "y");
    stickyCache.set(re, sticky);
  }
  sticky.lastIndex = start;
  const m = sticky.exec(input);
  return m && m.index === start ? m : null;
}

/* #2723 — the lowered cell matrix. Every predicate lowercased each cell
   per evaluation; the row-matrix identity is stable across filter
   keystrokes (the gridFilter store's displayCache materialization), so a
   WeakMap on the rows array turns O(n·m) toLowerCase per keystroke into
   one build per matrix identity. The worker path posts fresh row copies,
   so it misses and pays the build once per request — same as before. */
const loweredCache = new WeakMap<
  object,
  {
    lowered: string[][];
    length: number;
    /** #2705's sentinel, mirrored: the gridFilter store GROWS its
     * materialized matrix in place during a stream, so the entry extends
     * the tail when the length only grew; a replaced head (columns reset)
     * rebuilds. */
    first: readonly string[] | undefined;
  }
>();

function loweredRows(
  rows: readonly (readonly string[])[],
): readonly string[][] {
  const hit = loweredCache.get(rows);
  if (
    hit != null &&
    rows.length >= hit.length &&
    (rows.length === 0 || hit.first === rows[0])
  ) {
    for (let i = hit.length; i < rows.length; i++) {
      hit.lowered.push(rows[i]!.map((c) => c.toLowerCase()));
    }
    hit.length = rows.length;
    return hit.lowered;
  }
  const lowered = rows.map((r) => r.map((c) => c.toLowerCase()));
  loweredCache.set(rows, {
    lowered,
    length: rows.length,
    first: rows[0],
  });
  return lowered;
}

function tokenize(input: string, lowerColumns: string[]): FilterToken[] {
  const tokens: FilterToken[] = [];
  let i = 0;

  while (i < input.length) {
    // Skip whitespace.
    if (input[i]!.trim() === "") {
      i++;
      continue;
    }

    if (input[i] === "(") {
      tokens.push({ type: TokenType.LPAREN, value: "(" });
      i++;
      continue;
    }
    if (input[i] === ")") {
      tokens.push({ type: TokenType.RPAREN, value: ")" });
      i++;
      continue;
    }

    const andMatch = matchAt(AND_RE, input, i);
    if (andMatch) {
      tokens.push({ type: TokenType.AND, value: "AND" });
      i += andMatch[0].length;
      continue;
    }
    const orMatch = matchAt(OR_RE, input, i);
    if (orMatch) {
      tokens.push({ type: TokenType.OR, value: "OR" });
      i += orMatch[0].length;
      continue;
    }
    const notMatch = matchAt(NOT_RE, input, i);
    if (notMatch) {
      tokens.push({ type: TokenType.NOT, value: "NOT" });
      i += notMatch[0].length;
      continue;
    }

    // A column predicate (col OP val, col LIKE pat, col IS NULL, ...).
    const predicate = tryMatchPredicate(input, i, lowerColumns);
    if (predicate) {
      tokens.push({ type: TokenType.PREDICATE, value: "", predicate: predicate.node });
      i += predicate.consumed;
      continue;
    }

    // Otherwise a free-text term.
    const val = parseValue(input, i);
    if (val && val.consumed > 0) {
      tokens.push({ type: TokenType.TEXT, value: val.value });
      i += val.consumed;
      continue;
    }

    i++;
  }

  return tokens;
}

interface ColumnHit {
  colIndex: number;
  consumed: number;
}

function parseColumnIdentifier(
  input: string,
  start: number,
  lowerColumns: string[],
): ColumnHit | null {
  let i = start;
  while (i < input.length && input[i]!.trim() === "") i++;
  if (i >= input.length) return null;

  if (input[i] === '"' || input[i] === "`") {
    const quote = input[i]!;
    i++;
    let buffer = "";
    while (i < input.length) {
      if (input[i] === "\\" && i + 1 < input.length) {
        buffer += input[i + 1];
        i += 2;
      } else if (input[i] === quote) {
        if (i + 1 < input.length && input[i + 1] === quote) {
          buffer += quote;
          i += 2;
        } else {
          i++;
          break;
        }
      } else {
        buffer += input[i];
        i++;
      }
    }
    const colIdx = lowerColumns.indexOf(buffer.toLowerCase());
    if (colIdx !== -1) return { colIndex: colIdx, consumed: i - start };
    return null;
  }

  const m = matchAt(IDENTIFIER_RE, input, i);
  if (m) {
    const colIdx = lowerColumns.indexOf(m[0].toLowerCase());
    if (colIdx !== -1) {
      return { colIndex: colIdx, consumed: (i - start) + m[0].length };
    }
  }
  return null;
}

interface ValueHit {
  value: string;
  consumed: number;
}

function parseValue(input: string, start: number): ValueHit | null {
  let i = start;
  while (i < input.length && input[i]!.trim() === "") i++;
  if (i >= input.length) return null;

  if (input[i] === "'" || input[i] === '"') {
    const quote = input[i]!;
    i++;
    let buffer = "";
    while (i < input.length) {
      if (input[i] === "\\" && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === quote || next === "\\") buffer += next;
        else if (next === "n") buffer += "\n";
        else if (next === "t") buffer += "\t";
        else {
          buffer += "\\";
          buffer += next;
        }
        i += 2;
      } else if (input[i] === quote) {
        if (i + 1 < input.length && input[i + 1] === quote) {
          buffer += quote;
          i += 2;
        } else {
          i++; // closing quote
          break;
        }
      } else {
        buffer += input[i];
        i++;
      }
    }
    return { value: buffer, consumed: i - start };
  }

  // Unquoted value: read until whitespace, closing/opening paren, or comma.
  const valStart = i;
  while (
    i < input.length &&
    input[i]!.trim() !== "" &&
    input[i] !== ")" &&
    input[i] !== "(" &&
    input[i] !== ","
  ) {
    i++;
  }
  const raw = input.slice(valStart, i);
  if (raw === "") return null;
  return { value: raw, consumed: i - start };
}

interface PredicateHit {
  node: PredicateNode;
  consumed: number;
}

function tryMatchPredicate(
  input: string,
  start: number,
  lowerColumns: string[],
): PredicateHit | null {
  const col = parseColumnIdentifier(input, start, lowerColumns);
  if (!col) return null;

  const colIndex = col.colIndex;
  let p = start + col.consumed;

  const isQuotedCol = input[start] === '"' || input[start] === "`";
  const spaceStart = p;
  while (p < input.length && input[p]!.trim() === "") p++;
  if (p >= input.length) return null;

  const hadSpace = p > spaceStart;
  const canMatchKeyword = hadSpace || isQuotedCol;

  // 1. IS NULL / IS NOT NULL.
  if (canMatchKeyword) {
    const m = matchAt(IS_NULL_RE, input, p);
    if (m) {
      const isNot = m[1] != null;
      return {
        node: new PredicateNode({
          colIndex,
          op: isNot ? "IS NOT NULL" : "IS NULL",
          targetValue: "",
        }),
        consumed: p - start + m[0].length,
      };
    }
  }

  // 2. IN / NOT IN.
  if (canMatchKeyword) {
    const m = matchAt(IN_RE, input, p);
    if (m) {
      const isNot = m[1] != null;
      let inPos = p + m[0].length;
      const items: string[] = [];
      while (inPos < input.length) {
        while (
          inPos < input.length &&
          (input[inPos]!.trim() === "" || input[inPos] === ",")
        ) {
          inPos++;
        }
        if (inPos < input.length && input[inPos] === ")") {
          inPos++;
          break;
        }
        const item = parseValue(input, inPos);
        if (!item || item.consumed === 0) break;
        items.push(item.value);
        inPos += item.consumed;
      }
      return {
        node: new PredicateNode({
          colIndex,
          op: isNot ? "NOT IN" : "IN",
          targetValue: "",
          inValues: items,
        }),
        consumed: inPos - start,
      };
    }
  }

  // 3. BETWEEN x AND y.
  if (canMatchKeyword) {
    const m = matchAt(BETWEEN_RE, input, p);
    if (m) {
      let bPos = p + m[0].length;
      const minVal = parseValue(input, bPos);
      if (minVal) {
        bPos += minVal.consumed;
        let andPos = bPos;
        while (andPos < input.length && input[andPos]!.trim() === "") andPos++;
        const andMatch = matchAt(AND_KW_RE, input, andPos);
        if (andMatch) {
          let maxPos = andPos + andMatch[0].length;
          const maxVal = parseValue(input, maxPos);
          if (maxVal) {
            maxPos += maxVal.consumed;
            return {
              node: new PredicateNode({
                colIndex,
                op: "BETWEEN",
                targetValue: "",
                betweenMin: minVal.value,
                betweenMax: maxVal.value,
              }),
              consumed: maxPos - start,
            };
          }
        }
      }
    }
  }

  // 4. LIKE / ILIKE / NOT LIKE / NOT ILIKE.
  if (canMatchKeyword) {
    const m = matchAt(LIKE_RE, input, p);
    if (m) {
      const isNot = m[1] != null;
      const likeType = m[2]!.toUpperCase();
      const lPos = p + m[0].length;
      const patVal = parseValue(input, lPos);
      if (patVal) {
        const op = isNot ? `NOT ${likeType}` : likeType;
        return {
          node: new PredicateNode({
            colIndex,
            op,
            targetValue: patVal.value,
            likeRegex: likeToRegExp(patVal.value, likeType === "LIKE"),
          }),
          consumed: lPos - start + patVal.consumed,
        };
      }
    }
  }

  // 5. Comparison operators: >=, <=, !=, <>, ==, =, >, <, :
  const opMatch = matchAt(COMPARISON_RE, input, p);
  if (opMatch) {
    const op = opMatch[0];
    const oPos = p + op.length;
    const val = parseValue(input, oPos);
    if (val) {
      return {
        node: new PredicateNode({
          colIndex,
          op,
          targetValue: val.value,
        }),
        consumed: oPos - start + val.consumed,
      };
    }
  }

  return null;
}

// -----------------------------------------------------------------------------
// Predicate node
// -----------------------------------------------------------------------------

type PredicateKind =
  | "isNull"
  | "isNotNull"
  | "inList"
  | "notInList"
  | "between"
  | "like"
  | "notLike"
  | "ilike"
  | "notIlike"
  | "compare";

type Comparison = "eq" | "ne" | "gt" | "ge" | "lt" | "le" | "contains";

function kindOf(upperOp: string): PredicateKind {
  switch (upperOp) {
    case "IS NULL":
      return "isNull";
    case "IS NOT NULL":
      return "isNotNull";
    case "IN":
      return "inList";
    case "NOT IN":
      return "notInList";
    case "BETWEEN":
      return "between";
    case "LIKE":
      return "like";
    case "NOT LIKE":
      return "notLike";
    case "ILIKE":
      return "ilike";
    case "NOT ILIKE":
      return "notIlike";
    default:
      return "compare";
  }
}

/** `:` and any unknown operator compare as "contains" on text; `:` is also numeric equality. */
function cmpOf(op: string): Comparison {
  switch (op) {
    case "=":
    case "==":
      return "eq";
    case "!=":
    case "<>":
      return "ne";
    case ">":
      return "gt";
    case ">=":
      return "ge";
    case "<":
      return "lt";
    case "<=":
      return "le";
    default:
      return "contains";
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Flutter `_likeToRegExp` — `%` → `.*`, `_` → `.`, everything else literal. */
function likeToRegExp(pattern: string, caseSensitive: boolean): RegExp {
  let out = "^";
  for (const ch of pattern) {
    if (ch === "%") out += ".*";
    else if (ch === "_") out += ".";
    else out += escapeRegExp(ch);
  }
  out += "$";
  return new RegExp(out, caseSensitive ? "" : "i");
}

export class PredicateNode {
  readonly colIndex: number;
  readonly op: string;
  readonly targetValue: string;
  readonly inValues: readonly string[];
  readonly betweenMin: string | null;
  readonly betweenMax: string | null;
  /** Compiled once at parse time so the per-row scan never rebuilds it. */
  readonly likeRegex: RegExp | null;

  private readonly kind: PredicateKind;
  private readonly cmp: Comparison;
  private readonly lowerTarget: string;
  private readonly numTarget: number | null;
  private readonly inSet: Set<string>;
  private readonly numMin: number | null;
  private readonly numMax: number | null;

  constructor(opts: {
    colIndex: number;
    op: string;
    targetValue: string;
    inValues?: readonly string[];
    betweenMin?: string | null;
    betweenMax?: string | null;
    likeRegex?: RegExp | null;
  }) {
    this.colIndex = opts.colIndex;
    this.op = opts.op;
    this.targetValue = opts.targetValue;
    this.inValues = opts.inValues ?? [];
    this.betweenMin = opts.betweenMin ?? null;
    this.betweenMax = opts.betweenMax ?? null;
    this.likeRegex = opts.likeRegex ?? null;

    this.kind = kindOf(opts.op.toUpperCase().trim());
    this.cmp = cmpOf(opts.op);
    this.lowerTarget = opts.targetValue.toLowerCase();
    this.numTarget = toNumberOrNull(opts.targetValue);
    this.inSet = new Set(this.inValues.map((v) => v.toLowerCase().trim()));
    this.numMin = this.betweenMin == null ? null : toNumberOrNull(this.betweenMin);
    this.numMax = this.betweenMax == null ? null : toNumberOrNull(this.betweenMax);
  }

  evaluate(
    row: readonly string[],
    _lowerColumns: readonly string[],
    loweredRow?: readonly string[],
  ): boolean {
    if (this.colIndex < 0 || this.colIndex >= row.length) return false;
    const cellValue = row[this.colIndex]!;
    // #2723 — the pre-lowered cell when the caller holds a lowered matrix;
    // lowering then trimming equals the old lowercase().trim() for these
    // cases (case-folding never moves whitespace).
    const lowerCell =
      loweredRow != null ? loweredRow[this.colIndex]! : cellValue.toLowerCase();

    switch (this.kind) {
      case "isNull":
        return isNullCell(cellValue);
      case "isNotNull":
        return !isNullCell(cellValue);
      case "inList":
        return this.inSet.has(lowerCell.trim());
      case "notInList":
        return !this.inSet.has(lowerCell.trim());
      case "between": {
        const min = this.betweenMin;
        const max = this.betweenMax;
        if (min != null && max != null) {
          const numCell = toNumberOrNull(cellValue.trim());
          if (numCell != null && this.numMin != null && this.numMax != null) {
            return numCell >= this.numMin && numCell <= this.numMax;
          }
          return cellValue.localeCompare(min) >= 0 && cellValue.localeCompare(max) <= 0;
        }
        break;
      }
      case "like":
        return (this.likeRegex ?? likeToRegExp(this.targetValue, true)).test(cellValue);
      case "notLike":
        return !(this.likeRegex ?? likeToRegExp(this.targetValue, true)).test(
          cellValue,
        );
      case "ilike":
        return (this.likeRegex ?? likeToRegExp(this.targetValue, false)).test(
          cellValue,
        );
      case "notIlike":
        return !(this.likeRegex ?? likeToRegExp(this.targetValue, false)).test(
          cellValue,
        );
      case "compare":
        break;
    }

    // Numeric comparison when both values parse as numbers (the target
    // only — a text target never forces a cell parse).
    if (this.numTarget != null) {
      const numCell = toNumberOrNull(cellValue.trim());
      if (numCell != null) {
        switch (this.cmp) {
          case "eq":
            // `:` is equality between two numbers.
            return Math.abs(numCell - this.numTarget) < 1e-9;
          case "ne":
            return Math.abs(numCell - this.numTarget) >= 1e-9;
          case "gt":
            return numCell > this.numTarget;
          case "ge":
            return numCell >= this.numTarget;
          case "lt":
            return numCell < this.numTarget;
          case "le":
            return numCell <= this.numTarget;
          case "contains":
            // `:` alone is numeric equality.
            if (this.op === ":") return Math.abs(numCell - this.numTarget) < 1e-9;
            return lowerCell.includes(this.lowerTarget);
        }
      }
    }

    // String / lexicographic comparison.
    switch (this.cmp) {
      case "eq":
        return lowerCell === this.lowerTarget;
      case "contains":
        return lowerCell.includes(this.lowerTarget);
      case "ne":
        return lowerCell !== this.lowerTarget;
      case "gt":
        return lowerCell > this.lowerTarget;
      case "ge":
        return lowerCell >= this.lowerTarget;
      case "lt":
        return lowerCell < this.lowerTarget;
      case "le":
        return lowerCell <= this.lowerTarget;
    }
  }
}

function toNumberOrNull(s: string): number | null {
  const t = s.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function isNullCell(cellValue: string): boolean {
  // #2686 m9 — "" counts as NULL by DESIGN: Dart parity
  // (grid_filter_engine.dart:357 `cellValue.isEmpty`), the staging
  // buffer's rowsToStrings never emits "" for a real NULL anyway.
  return cellValue === "NULL" || cellValue === "null" || cellValue === "";
}


// -----------------------------------------------------------------------------
// AST
// -----------------------------------------------------------------------------

export abstract class FilterAstNode {
  abstract evaluate(
    row: readonly string[],
    lowerColumns: readonly string[],
    loweredRow?: readonly string[],
  ): boolean;
}

class AndNode extends FilterAstNode {
  constructor(
    private readonly left: FilterAstNode,
    private readonly right: FilterAstNode,
  ) {
    super();
  }
  evaluate(
    row: readonly string[],
    lowerColumns: readonly string[],
    loweredRow?: readonly string[],
  ): boolean {
    return (
      this.left.evaluate(row, lowerColumns, loweredRow) &&
      this.right.evaluate(row, lowerColumns, loweredRow)
    );
  }
}

class OrNode extends FilterAstNode {
  constructor(
    private readonly left: FilterAstNode,
    private readonly right: FilterAstNode,
  ) {
    super();
  }
  evaluate(
    row: readonly string[],
    lowerColumns: readonly string[],
    loweredRow?: readonly string[],
  ): boolean {
    return (
      this.left.evaluate(row, lowerColumns, loweredRow) ||
      this.right.evaluate(row, lowerColumns, loweredRow)
    );
  }
}

class NotNode extends FilterAstNode {
  constructor(private readonly child: FilterAstNode) {
    super();
  }
  evaluate(
    row: readonly string[],
    lowerColumns: readonly string[],
    loweredRow?: readonly string[],
  ): boolean {
    return !this.child.evaluate(row, lowerColumns, loweredRow);
  }
}

class FreeTextNode extends FilterAstNode {
  private readonly lowerTerm: string;
  constructor(term: string) {
    super();
    this.lowerTerm = term.toLowerCase();
  }
  evaluate(
    row: readonly string[],
    _lowerColumns: readonly string[],
    loweredRow?: readonly string[],
  ): boolean {
    // #2723 — the lowered matrix hits `includes` directly; the fallback
    // keeps the per-cell lowercase for a caller without one.
    const cells = loweredRow ?? row.map((c) => c.toLowerCase());
    for (let c = 0; c < cells.length; c++) {
      if (cells[c]!.includes(this.lowerTerm)) return true;
    }
    return false;
  }
}

// -----------------------------------------------------------------------------
// Parser
// -----------------------------------------------------------------------------

class FilterParser {
  private pos = 0;

  constructor(private readonly tokens: FilterToken[]) {}

  parse(): FilterAstNode | null {
    if (this.tokens.length === 0) return null;
    return this.parseOr();
  }

  private parseOr(): FilterAstNode {
    let node = this.parseAnd();
    while (this.match(TokenType.OR)) {
      node = new OrNode(node, this.parseAnd());
    }
    return node;
  }

  private parseAnd(): FilterAstNode {
    let node = this.parseUnary();
    while (this.match(TokenType.AND) || this.isImplicitAnd()) {
      node = new AndNode(node, this.parseUnary());
    }
    return node;
  }

  private isImplicitAnd(): boolean {
    if (this.pos >= this.tokens.length) return false;
    const type = this.tokens[this.pos]!.type;
    return (
      type === TokenType.PREDICATE ||
      type === TokenType.TEXT ||
      type === TokenType.LPAREN ||
      type === TokenType.NOT
    );
  }

  private parseUnary(): FilterAstNode {
    if (this.match(TokenType.NOT)) return new NotNode(this.parseUnary());
    return this.parsePrimary();
  }

  private parsePrimary(): FilterAstNode {
    if (this.match(TokenType.LPAREN)) {
      const node = this.parseOr();
      this.consume(TokenType.RPAREN);
      return node;
    }
    if (this.pos < this.tokens.length) {
      const token = this.tokens[this.pos++]!;
      if (token.type === TokenType.PREDICATE && token.predicate) {
        return token.predicate;
      }
      return new FreeTextNode(token.value);
    }
    return new FreeTextNode("");
  }

  private match(type: TokenType): boolean {
    if (this.pos < this.tokens.length && this.tokens[this.pos]!.type === type) {
      this.pos++;
      return true;
    }
    return false;
  }

  private consume(type: TokenType): void {
    if (this.pos < this.tokens.length && this.tokens[this.pos]!.type === type) {
      this.pos++;
    }
  }
}

// -----------------------------------------------------------------------------
// Public API
// -----------------------------------------------------------------------------

/** Evaluate [filterText] against [rows]; returns the matching row indices. */
export function filterRowIndices(
  filterText: string,
  columns: readonly string[],
  rows: readonly (readonly string[])[],
): number[] {
  const trimmed = filterText.trim();
  if (trimmed === "" || columns.length === 0 || rows.length === 0) {
    return rows.map((_, i) => i);
  }

  const lowerColumns = columns.map((c) => c.toLowerCase());

  try {
    const tokens = tokenize(trimmed, lowerColumns);
    if (tokens.length === 0) return rows.map((_, i) => i);

    const ast = new FilterParser(tokens).parse();
    if (ast == null) return fallbackSubstringFilter(trimmed, rows);

    // #2723 — one lowered-matrix build per rows identity, then the
    // predicates read the pre-lowered cells.
    const lowered = loweredRows(rows);
    const matching: number[] = [];
    for (let r = 0; r < rows.length; r++) {
      if (ast.evaluate(rows[r]!, lowerColumns, lowered[r])) matching.push(r);
    }
    return matching;
  } catch {
    // Graceful fallback to multi-term substring match on parse errors.
    return fallbackSubstringFilter(trimmed, rows);
  }
}

function fallbackSubstringFilter(
  input: string,
  rows: readonly (readonly string[])[],
): number[] {
  const terms = input
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (terms.length === 0) return rows.map((_, i) => i);

  // #2723 — the shared lowered-matrix cache serves this path too.
  const lowered = loweredRows(rows);
  const result: number[] = [];
  for (let r = 0; r < rows.length; r++) {
    const row = lowered[r]!;
    let matchAll = true;
    for (const term of terms) {
      let termMatch = false;
      for (let c = 0; c < row.length; c++) {
        if (row[c]!.includes(term)) {
          termMatch = true;
          break;
        }
      }
      if (!termMatch) {
        matchAll = false;
        break;
      }
    }
    if (matchAll) result.push(r);
  }
  return result;
}

// -----------------------------------------------------------------------------
// Worker offload
// -----------------------------------------------------------------------------

type FilterWorkerRequest = {
  id: number;
  filterText: string;
  columns: string[];
  rows: string[][];
};

type FilterWorkerResponse = { id: number; indices: number[] };

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<
  number,
  { resolve: (indices: number[]) => void; reject: (err: unknown) => void }
>();

/** #2779 MIN-3: a crashed/terminated worker answers NOTHING — reject every
 * parked request so the caller can fall back to the synchronous filter
 * instead of the grid silently sticking on the old match set, and drop the
 * dead worker so the next filter recreates it. */
function failPending(err: unknown) {
  const parked = [...pending.values()];
  pending.clear();
  for (const p of parked) p.reject(err);
}

function getWorker(): Worker {
  if (!worker) {
    // #2779 review: capture the constructed worker in a local — the
    // error listener retires ONLY its own instance (`worker === dead`
    // guard), so a stale event after a resetFilterWorker() replacement
    // cannot null the fresh worker.
    const dead = new Worker(new URL("./filter.worker.ts", import.meta.url), {
      type: "module",
    });
    dead.addEventListener("message", (ev: MessageEvent<FilterWorkerResponse>) => {
      const entry = pending.get(ev.data.id);
      pending.delete(ev.data.id);
      entry?.resolve(ev.data.indices);
    });
    dead.addEventListener("error", (ev: ErrorEvent) => {
      // A stale event after a resetFilterWorker() replacement is a
      // no-op — failPending() must not reject the FRESH worker's entries.
      if (worker !== dead) return;
      worker = null;
      dead.terminate();
      failPending(ev.error ?? new Error(ev.message || "filter worker failed"));
    });
    worker = dead;
  }
  return worker;
}

/**
 * Adaptively evaluates [filterText] against [rows]: synchronously below
 * `cellThreshold` payload cells (rows × cols, #2713 f2), offloaded to a
 * Web Worker at or above it (Flutter `filterRowIndicesAdaptive` /
 * `foundation.compute` parity, #2084).
 */
export function filterRowIndicesAdaptive(
  filterText: string,
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  cellThreshold: number = kFilterWorkerCellThreshold,
): Promise<number[]> {
  const trimmed = filterText.trim();
  if (trimmed === "" || columns.length === 0 || rows.length === 0) {
    return Promise.resolve(rows.map((_, i) => i));
  }
  if (rows.length * columns.length < cellThreshold) {
    return Promise.resolve(filterRowIndices(filterText, columns, rows));
  }
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    const request: FilterWorkerRequest = {
      id,
      filterText,
      columns: [...columns],
      rows: rows.map((r) => [...r]),
    };
    getWorker().postMessage(request);
  });
}

/** Test seam: drop the cached worker (the engine stays synchronous in tests). */
export function resetFilterWorker(): void {
  worker?.terminate();
  worker = null;
  failPending(new Error("filter worker reset"));
}