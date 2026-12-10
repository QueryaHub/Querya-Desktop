/**
 * SDUI descriptor parser (#2303) — the unified degradation policy:
 *
 * - a broken node NEVER takes the descriptor down: it is skipped with a
 *   diagnostic carrying its JSON path (Flutter's liberal stance);
 * - an enum typo is a DIAGNOSTIC with the fallback it chose — not a
 *   silent correction;
 * - pathological nesting throws a TYPED SduiParseError with the path at
 *   the limit, never a bare stack-overflow RangeError;
 * - `children` that is missing is legitimately empty; `children` that is
 *   present but not an array gets a diagnostic and falls back to [].
 */

import type {
  SduiButtonVariant,
  SduiNode,
  SduiPanelNode,
  SduiStackDirection,
  SduiTextRole,
} from "./types";

const BUTTON_VARIANTS = new Set<SduiButtonVariant>([
  "primary",
  "secondary",
  "ghost",
  "destructive",
]);
const TEXT_ROLES = new Set<SduiTextRole>(["heading", "body", "muted"]);
const STACK_DIRS = new Set<SduiStackDirection>(["column", "row"]);
const GAPS = new Set(["sm", "md", "lg"]);

/** Nesting bound — a descriptor deeper than this is pathological
 * (#2303): the parser reports the typed error instead of overrunning. */
const MAX_DEPTH = 64;

/** One parser diagnostic: where in the descriptor, what happened, and
 * (for enums) which fallback the parser chose. */
export type SduiDiagnostic = { path: string; message: string };

/** A parsed panel plus the degradation trail that produced it. */
export type ParsedPanel = {
  panel: SduiPanelNode;
  diagnostics: SduiDiagnostic[];
};

export class SduiParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SduiParseError";
  }
}

type Ctx = { diagnostics: SduiDiagnostic[]; depth: number };

function note(ctx: Ctx, path: string, message: string): void {
  ctx.diagnostics.push({ path, message });
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function parseChildren(raw: unknown, path: string, ctx: Ctx): SduiNode[] {
  // MISSING children is a legitimate empty container — not a defect.
  // PRESENT-but-null gets the diagnostic like any other non-array
  // (the review differential: null used to bypass it silently).
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    note(ctx, path, `expected array, got ${describe(raw)} — using []`);
    return [];
  }
  const out: SduiNode[] = [];
  raw.forEach((item, i) => {
    // #2303: a broken CHILD is skipped with a diagnostic — the siblings
    // still render.
    const node = parseNode(item, `${path}[${i}]`, ctx);
    if (node) out.push(node);
  });
  return out;
}

function parseNode(raw: unknown, path: string, ctx: Ctx): SduiNode | null {
  if (ctx.depth >= MAX_DEPTH) {
    throw new SduiParseError(
      `${path}: nested deeper than ${MAX_DEPTH} levels — descriptor too deep`,
    );
  }
  ctx.depth += 1;
  try {
    return parseNodeAtDepth(raw, path, ctx);
  } finally {
    ctx.depth -= 1;
  }
}

function parseNodeAtDepth(
  raw: unknown,
  path: string,
  ctx: Ctx,
): SduiNode | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    note(ctx, path, `expected object, got ${describe(raw)} — node skipped`);
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== "string") {
    note(ctx, path, "type: required string — node skipped");
    return null;
  }

  switch (type) {
    case "panel": {
      const id = obj.id;
      const title = obj.title;
      return {
        type: "panel",
        id: typeof id === "string" ? id : undefined,
        title: typeof title === "string" ? title : undefined,
        children: parseChildren(obj.children, `${path}.children`, ctx),
      };
    }
    case "text": {
      if (typeof obj.text !== "string") {
        note(ctx, path, "text: required string — node skipped");
        return null;
      }
      const role = obj.role;
      const roleOk =
        typeof role === "string" && TEXT_ROLES.has(role as SduiTextRole);
      if (role !== undefined && !roleOk) {
        // #2303: the enum typo is VISIBLE — the fallback is chosen, not
        // silent.
        note(
          ctx,
          `${path}.role`,
          `unknown ${JSON.stringify(role)} — falling back to "body"`,
        );
      }
      return {
        type: "text",
        text: obj.text,
        role: roleOk ? (role as SduiTextRole) : "body",
      };
    }
    case "button": {
      if (typeof obj.id !== "string" || !obj.id) {
        note(ctx, path, "id: required non-empty string — node skipped");
        return null;
      }
      if (typeof obj.label !== "string") {
        note(ctx, path, "label: required string — node skipped");
        return null;
      }
      const variant = obj.variant;
      const variantOk =
        typeof variant === "string" &&
        BUTTON_VARIANTS.has(variant as SduiButtonVariant);
      if (variant !== undefined && !variantOk) {
        note(
          ctx,
          `${path}.variant`,
          `unknown ${JSON.stringify(variant)} — falling back to "secondary"`,
        );
      }
      const action = obj.action;
      return {
        type: "button",
        id: obj.id,
        label: obj.label,
        variant: variantOk ? (variant as SduiButtonVariant) : "secondary",
        action: typeof action === "string" ? action : undefined,
      };
    }
    case "divider":
      return { type: "divider" };
    case "stack": {
      const direction = obj.direction;
      const directionOk =
        typeof direction === "string" &&
        STACK_DIRS.has(direction as SduiStackDirection);
      if (direction !== undefined && !directionOk) {
        note(
          ctx,
          `${path}.direction`,
          `unknown ${JSON.stringify(direction)} — falling back to "column"`,
        );
      }
      const gap = obj.gap;
      const gapOk = typeof gap === "string" && GAPS.has(gap);
      if (gap !== undefined && !gapOk) {
        note(
          ctx,
          `${path}.gap`,
          `unknown ${JSON.stringify(gap)} — falling back to "md"`,
        );
      }
      return {
        type: "stack",
        direction: directionOk
          ? (direction as SduiStackDirection)
          : "column",
        gap: gapOk ? (gap as "sm" | "md" | "lg") : "md",
        children: parseChildren(obj.children, `${path}.children`, ctx),
      };
    }
    default:
      // #2303: an unknown node type is skipped WITH a diagnostic — the
      // rest of the descriptor renders.
      note(ctx, `${path}.type`, `unknown ${JSON.stringify(type)} — node skipped`);
      return null;
  }
}

/** Root must be a `panel` node (host mounts one panel surface) — a broken
 * root has no surface to render, so it still throws. */
export function parseSduiPanelWithDiagnostics(raw: unknown): ParsedPanel {
  const ctx: Ctx = { diagnostics: [], depth: 0 };
  const node = parseNode(raw, "$", ctx);
  if (!node || node.type !== "panel") {
    // Fold the recorded diagnostics into the throw — a bare describe()
    // loses the WHY (review round).
    const first = ctx.diagnostics[0];
    const got = node
      ? `"${node.type}"`
      : first
        ? `${describe(raw)} — ${first.message}`
        : describe(raw);
    throw new SduiParseError(`$: root must be type "panel", got ${got}`);
  }
  return { panel: node, diagnostics: ctx.diagnostics };
}

/** Parse a panel descriptor; degrades liberal (#2303), throws
 * [SduiParseError] only when the ROOT is unusable. */
export function parseSduiPanel(raw: unknown): SduiPanelNode {
  return parseSduiPanelWithDiagnostics(raw).panel;
}

/** Parse one node standalone; a skipped (broken) node throws here — the
 * liberal policy belongs to the whole-descriptor parse. */
export function parseSduiNode(raw: unknown, path = "$"): SduiNode {
  const ctx: Ctx = { diagnostics: [], depth: 0 };
  const node = parseNode(raw, path, ctx);
  if (!node) {
    const why = ctx.diagnostics[0]?.message ?? "invalid node";
    throw new SduiParseError(`${path}: ${why}`);
  }
  return node;
}
