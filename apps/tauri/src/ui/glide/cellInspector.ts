/**
 * #2086: the cell inspector's per-cell formatting — the Tauri side of
 * Flutter `grid_cell_popover_inspector.dart`. The grid itself only inlines
 * `JSON.stringify` (`cellText`); the inspector opens a rich view per cell:
 * pretty JSON / indented XML for structured values, a hex byte preview for
 * binary cells.
 */

export type CellKind = "json" | "xml" | "binary" | "text";

const HEX_BODY = /^[0-9a-fA-F]+$/;

/** Flutter `_looksLikeJson` — braced/bracketed text. */
export function looksLikeJson(text: string): boolean {
  const t = text.trim();
  return (
    (t.startsWith("{") && t.endsWith("}")) ||
    (t.startsWith("[") && t.endsWith("]"))
  );
}

/** Flutter `_looksLikeXml` — tag-bracketed text. */
export function looksLikeXml(text: string): boolean {
  const t = text.trim();
  return t.startsWith("<") && t.endsWith(">");
}

/** Flutter `_isHex` — an even-length hex string, optionally `\x`/`0x`
 * prefixed and space-separated (the Postgres bytea text form). shortcut:
 * unlike Flutter's button-only `_isHex`, the automatic kind detection
 * demands a stronger binary signal — a hex letter (a-f) AND (a prefix,
 * whitespace-separated pairs, or ≥8 hex chars) — so short word-shaped cells
 * ("cafe", "beef") and all-digit cells ("12345678") stay text. */
export function looksLikeHex(text: string): boolean {
  const t = text.trim();
  if (t.length < 4) return false;
  let hex = t;
  const prefixed =
    hex.startsWith("\\x") ||
    hex.startsWith("\\X") ||
    hex.startsWith("0x") ||
    hex.startsWith("0X");
  if (prefixed) hex = hex.slice(2);
  const clean = hex.replace(/\s+/g, "");
  if (clean.length === 0 || clean.length % 2 !== 0) return false;
  if (!HEX_BODY.test(clean)) return false;
  if (!/[a-fA-F]/.test(clean)) return false;
  return prefixed || /\s/.test(t) || clean.length >= 8;
}

/** Flutter `_detectKind` + `_isHex`: json > xml > binary > text. */
export function detectCellKind(text: string): CellKind {
  if (looksLikeJson(text)) {
    try {
      JSON.parse(text);
      return "json";
    } catch {
      // Braced but not JSON (e.g. `{a: 1}`) — keep looking.
    }
  }
  if (looksLikeXml(text)) return "xml";
  if (looksLikeHex(text)) return "binary";
  return "text";
}

export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export function minifyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}

const OPEN_TAG = /^<([^\s/>]+)/;

function isOpenTag(token: string): boolean {
  return (
    token.startsWith("<") &&
    !token.startsWith("</") &&
    !token.startsWith("<?") &&
    !token.startsWith("<!") &&
    !token.endsWith("/>")
  );
}

function tagName(token: string): string {
  return OPEN_TAG.exec(token)?.[1] ?? "";
}

/**
 * Indent XML one level per element. Flutter `XmlHtmlFormatter.format` is a
 * full port; the inspector only needs the preview, so a token walk over the
 * tag stream is enough — declarations, comments and CDATA keep their own
 * depth. shortcut: only the exact `open + text + matching close` triple is
 * kept inline (`<a>text</a>` stays one line); a byte-exact formatter port
 * only if users edit XML here.
 */
export function formatXml(xml: string): string {
  const raw = xml
    .replace(/>\s*</g, "><")
    .split(/(?<=>)|(?=<)/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const lines: string[] = [];
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    const pad = "  ".repeat(depth);
    if (isOpenTag(t)) {
      // Inline element: `<a>text</a>` — merge only the exact triple.
      const text = raw[i + 1];
      const close = raw[i + 2];
      if (
        text !== undefined &&
        !text.startsWith("<") &&
        close === `</${tagName(t)}>`
      ) {
        lines.push(pad + t + text + close);
        i += 2;
        continue;
      }
      lines.push(pad + t);
      depth += 1;
    } else if (t.startsWith("</")) {
      depth = Math.max(0, depth - 1);
      lines.push("  ".repeat(depth) + t);
    } else {
      lines.push(pad + t);
    }
  }
  return lines.join("\n");
}

/** Flutter `_formatHex` — uppercased space-separated byte pairs, prefix kept. */
export function hexBytePreview(text: string): string {
  let raw = text.trim();
  let prefix = "";
  if (raw.startsWith("\\x") || raw.startsWith("\\X")) {
    prefix = "\\x";
    raw = raw.slice(2);
  } else if (raw.startsWith("0x") || raw.startsWith("0X")) {
    prefix = "0x";
    raw = raw.slice(2);
  }
  const clean = raw.replace(/\s+/g, "").toUpperCase();
  if (clean.length === 0) return text;
  const pairs: string[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    pairs.push(clean.slice(i, i + 2));
  }
  const body = pairs.join(" ");
  return prefix ? `${prefix} ${body}` : body;
}

/** UTF-8 byte count — the inspector footer's `B` metric. */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}