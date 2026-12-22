/**
 * Strips JSONC (comments, trailing commas) to valid JSON for `JSON.parse`.
 *
 * 1:1 port of `lib/core/theme/parser/jsonc_preprocessor.dart` (#2383): the
 * shipped samples are .jsonc, and JSONC is stripped before decode even for
 * .json files (docs/theme-import.md). String literals are copied byte for
 * byte, so line and block comment markers inside strings survive; a trailing
 * comma before `}`/`]` is dropped; an unterminated string or a trailing
 * backslash is copied to the end instead of throwing.
 */
export function stripJsonc(input: string): string {
  const out: string[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i] as string;
    const next = i + 1 < len ? input[i + 1] : "";

    if (ch === '"') {
      // One scan finds the closing quote; the literal is copied as a slice.
      const end = stringLiteralEnd(input, i);
      out.push(input.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && input[i] !== "\n") {
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len) {
        if (input[i] === "*" && i + 1 < len && input[i + 1] === "/") {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === ",") {
      // #2702: the lookahead skips comments too — a trailing comma
      // followed by `/* c */ }` must still drop, else the strip output
      // keeps the comma and JSON.parse rejects it (the Rust port's fix).
      let j = i + 1;
      for (;;) {
        while (j < len && isWhitespace(input[j] as string)) {
          j++;
        }
        const n1 = j + 1 < len ? input[j + 1] : "";
        if (input[j] === "/" && n1 === "/") {
          j += 2;
          while (j < len && input[j] !== "\n") {
            j++;
          }
          continue;
        }
        if (input[j] === "/" && n1 === "*") {
          j += 2;
          while (j < len) {
            if (input[j] === "*" && j + 1 < len && input[j + 1] === "/") {
              j += 2;
              break;
            }
            j++;
          }
          continue;
        }
        break;
      }
      if (j < len && (input[j] === "}" || input[j] === "]")) {
        i++;
        continue;
      }
    }

    out.push(ch);
    i++;
  }

  return out.join("");
}

function isWhitespace(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r";
}

/**
 * Offset after the string literal that opens at `start` (a `"`): past its
 * closing quote, or the end of `s` when it is not terminated. A backslash
 * escapes the next character.
 */
function stringLiteralEnd(s: string, start: number): number {
  const len = s.length;
  let i = start + 1;
  while (i < len) {
    const code = s.charCodeAt(i);
    if (code === 0x5c) {
      // Backslash: skip the escaped character (past the end is fine — the
      // loop condition ends the scan, matching the Dart port).
      i += 2;
      continue;
    }
    if (code === 0x22) return i + 1;
    i++;
  }
  return len;
}