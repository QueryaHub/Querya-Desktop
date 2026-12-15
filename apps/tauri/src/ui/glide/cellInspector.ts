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
 * unlike Flutter's button-only `_isHex`, the automatic kind detection also
 * demands a hex letter (a-f) or an explicit prefix, so a plain all-digit cell
 * ("12345678") stays text instead of getting a byte preview. */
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
  return prefixed || /[a-fA-F]/.test(clean);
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

/**
 * Indent XML one level per element. Flutter `XmlHtmlFormatter.format` is a
 * full port; the inspector only needs the preview, so a token walk over the
 * tag stream is enough — declarations, comments and CDATA stay at depth 0.
 * shortcut: text nodes keep their inline whitespace; a byte-exact formatter
 * port only if users edit XML here.
 */
export function formatXml(xml: string): string {
  const raw = xml
    .replace(/>\s*</g, "><")
    .split(/(?<=>)|(?=<)/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  // Keep short text inline: `<a>text</a>` stays one line instead of three.
  const tokens: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    const next = raw[i + 1];
    if (!t.startsWith("<") && tokens.length > 0 && next?.startsWith("</")) {
      tokens[tokens.length - 1] += t + next;
      i++;
    } else {
      tokens.push(t);
    }
  }
  let depth = 0;
  const lines: string[] = [];
  for (const token of tokens) {
    if (token.startsWith("</")) {
      depth = Math.max(0, depth - 1);
      lines.push("  ".repeat(depth) + token);
    } else if (
      token.startsWith("<") &&
      !token.startsWith("<?") &&
      !token.startsWith("<!") &&
      !token.endsWith("/>")
    ) {
      lines.push("  ".repeat(depth) + token);
      // An inline element merged with its text (`<a>t</a>`) already carries
      // its closing tag — depth must not grow.
      if (!token.includes("</")) depth += 1;
    } else {
      lines.push("  ".repeat(depth) + token);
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