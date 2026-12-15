/**
 * Transaction-script splitter — the DML preview dialog (#2087) hands the
 * user's EDITED script back for apply; statements ride the wire as an
 * array and Rust executes them in one transaction.
 *
 * A quote/comment-aware state machine: `;` inside `'…'`, `"…"` or `` `…` ``
 * strings (with `''`/`""` doubling, and backslash escapes when the
 * dialect's lexer has them), `--` line comments and `/* … *​/` blocks
 * never split, and neither does a `;` inside parentheses. Wrapper-only
 * statements (BEGIN / START TRANSACTION / COMMIT) are dropped — the Rust
 * apply opens its own transaction, and a nested BEGIN would fail or warn
 * per dialect.
 *
 * `backslashEscapes` matches the string lexer the plan was generated
 * with (Rust `format_string_literal`): only MySQL escapes backslashes;
 * postgres/sqlite keep `\` literal, and honouring an escape there would
 * swallow the closing quote of a value ending in a backslash (#2087
 * security review: parser differential).
 */
export function splitScript(
  script: string,
  backslashEscapes = false,
): string[] {
  const statements: string[] = [];
  let buf = "";
  let depth = 0;
  let quote: string | null = null;
  let i = 0;
  const n = script.length;
  while (i < n) {
    const c = script[i]!;
    if (quote !== null) {
      buf += c;
      if (backslashEscapes && c === "\\" && quote !== "`" && i + 1 < n) {
        // Backslash escape: consume the escaped character verbatim.
        buf += script[i + 1]!;
        i += 2;
        continue;
      }
      if (c === quote) {
        // Doubled quote ('' "") is an escaped quote, not the end.
        if (script[i + 1] === quote) {
          buf += script[i + 1]!;
          i += 2;
          continue;
        }
        quote = null;
      }
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      buf += c;
      i++;
      continue;
    }
    if (c === "-" && script[i + 1] === "-") {
      while (i < n && script[i] !== "\n") {
        buf += script[i]!;
        i++;
      }
      continue;
    }
    if (c === "/" && script[i + 1] === "*") {
      const end = script.indexOf("*/", i + 2);
      if (end < 0) {
        buf += script.slice(i);
        i = n;
      } else {
        buf += script.slice(i, end + 2);
        i = end + 2;
      }
      continue;
    }
    if (c === "(") depth += 1;
    else if (c === ")") {
      if (depth > 0) depth -= 1;
    } else if (c === ";" && depth === 0) {
      statements.push(buf);
      buf = "";
      i++;
      continue;
    }
    buf += c;
    i++;
  }
  statements.push(buf);
  return statements
    .map((s) => s.trim().replace(/;+\s*$/, "").trim())
    .filter((s) => s.length > 0 && !WRAPPER_ONLY.test(s));
}

/** BEGIN / START TRANSACTION / COMMIT — the apply's own transaction. */
const WRAPPER_ONLY =
  /^(?:begin\b|start\s+transaction|begin\s+transaction|commit\b)/i;