/**
 * VS Code `include` chain resolution (#2386) — a deliberate Tauri
 * improvement over Flutter: Dark+ ships ZERO own colors and inherits its
 * whole palette from a base theme, and the Flutter parser has no include
 * handling, so such themes import nearly empty there. Resolution walks the
 * chain with a depth cap and a cycle guard, issuing one read per layer
 * through the injected reader (production: `themesRead` rides the Rust
 * command; tests: a fixture map).
 *
 * Merge rule — base merged FIRST, the including theme wins: plain objects
 * merge per key (so `colors` merges key by key), arrays and scalars are
 * replaced by the higher layer (a child `tokenColors` beats the base's; a
 * child WITHOUT `tokenColors` keeps the base's).
 *
 * Guards (docs/theme-import.md → "Include chains"):
 * - depth: at most {@link INCLUDE_MAX_DEPTH} include hops; a deeper chain
 *   truncates with the nearest loaded base (Tauri deviation from Flutter);
 * - cycle: a file already on the chain ends resolution — the layers merged
 *   so far are kept, never an infinite loop;
 * - missing include: a per-entry skip reason (`Include not found: "…"`),
 *   never a crash (the M5 drop-reason culture);
 * - containment (#2441): an include that resolves OUTSIDE the themes root
 *   — a `..` walk or an absolute path past it — is a per-entry skip reason
 *   (`Include outside themes root: "…"`), never a read.
 */
import { stripJsonc } from "./jsonc";

/** Depth cap: at most this many include hops per chain (~5, #2386). */
export const INCLUDE_MAX_DEPTH = 5;

/** Reader contract: resolved path → raw file content; rejects when missing. */
export type ThemeFileReader = (path: string) => Promise<string>;

export type IncludeChainResult =
  | { readonly ok: true; /** The merged document as JSON text. */
    readonly raw: string }
  | { readonly ok: false; /** Per-entry skip reason (M5 culture). */
    readonly reason: string };

/**
 * Resolves the `include` chain rooted at (`path`, `raw`) and returns the
 * merged document as JSON. Layers: the including theme first, each include
 * resolved relative to the file that declares it.
 *
 * `rootDir` is the themes root: an include that resolves OUTSIDE it (a
 * `..` walk or an absolute path past the root) ends the chain with a
 * per-entry skip reason instead of reading the file (#2441 containment).
 */
export async function resolveThemeIncludes(
  path: string,
  raw: string,
  readFile: ThemeFileReader,
  rootDir: string,
  maxDepth: number = INCLUDE_MAX_DEPTH,
): Promise<IncludeChainResult> {
  const root = decodeLayer(path, raw);
  if (!root.ok) return root;
  const rootPrefix = normalizePath(rootDir);
  // #2471: an empty root is the cwd — every resolved path is inside it.
  // (Without this, a root-level file's own directory include failed: the
  // boundary would be "/" while the resolved include stays relative.)
  const rootBoundary =
    rootPrefix === ""
      ? ""
      : rootPrefix.endsWith("/")
        ? rootPrefix
        : `${rootPrefix}/`;

  // layers[0] is the including theme; later entries are deeper bases.
  const layers: Record<string, unknown>[] = [root.root];
  // m3: the cycle key is case-insensitive on a drive path — "C:/a" and
  // "c:/a" name the same file on Windows.
  const visited = new Set<string>([keyOf(normalizePath(path))]);
  let currentPath = path;
  let depth = 0;
  // m1: per-entry skip reasons — one broken include no longer kills the
  // whole chain (VS Code loads what it can); the theme fails only when
  // NOTHING readable is found.
  const skips: string[] = [];

  while (depth < maxDepth) {
    const includes = includeList(layers[layers.length - 1]);
    if (includes.length === 0) break;
    const baseDir = currentPath;
    let stepped = false;
    // Resolve array includes in REVERSE: the merge below assigns deeper
    // layers first, so the LAST listed entry ends up on top (later
    // entries override earlier, the including theme overrides all).
    for (const inc of [...includes].reverse()) {
      const resolved = joinIncludePath(rootBoundary, baseDir, inc);
      if (resolved === null) {
        // #2441 containment: outside the themes root — never read.
        // m1: with other includes readable the theme still loads; the
        // reason rides as a skip, the chain dies only when nothing reads.
        skips.push(`Include outside themes root: "${inc}"`);
        continue;
      }
      // m3: the cycle key folds the case of a drive path.
      // m3: the cycle key folds the case of a drive path — a root
      // seeded under "C:/…" and an include that spells it "c:/…" (or
      // re-includes itself) must hit the same guard entry.
      if (visited.has(keyOf(resolved))) continue; // cycle guard: revisit ends it
      const content = await readFile(resolved).catch(() => null);
      if (content === null) {
        skips.push(`Include not found: "${resolved}"`);
        continue;
      }
      const layer = decodeLayer(resolved, content);
      if (!layer.ok) {
        skips.push(layer.reason);
        continue;
      }
      visited.add(keyOf(resolved));
      layers.push(layer.root);
      currentPath = resolved;
      stepped = true;
    }
    // A cycle at this level (or no readable include) ends the walk with
    // the layers merged so far — the chain is finite, the theme loads.
    if (!stepped) break;
    depth += 1;
  }

  if (layers.length === 1 && skips.length > 0) {
    // m1: every include skipped and nothing loaded below the root — the
    // chain carries the LAST skip reason: includes resolve in reverse and
    // merge deeper-first, so the last entry is the one the user lists on
    // top (the M5 drop-reason culture).
    return { ok: false, reason: skips[skips.length - 1]! };
  }

  let merged: Record<string, unknown> = {};
  // Deepest base first, the including theme last — the higher layer wins.
  for (let i = layers.length - 1; i >= 1; i--) {
    merged = deepMerge(merged, layers[i]);
  }
  merged = deepMerge(merged, layers[0]);
  return { ok: true, raw: JSON.stringify(merged) };
}

type DecodedLayer =
  | { readonly ok: true; readonly root: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string };

/** JSONC strip + decode; the layer root must be a JSON object. */
function decodeLayer(path: string, raw: string): DecodedLayer {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stripJsonc(raw));
  } catch (e) {
    return {
      ok: false,
      reason: `Include "${path}" is not valid JSON: ${
        e instanceof Error ? e.message : String(e)
      }`,
    };
  }
  if (!isRecord(decoded)) {
    return { ok: false, reason: `Include "${path}" root is not a JSON object` };
  }
  return { ok: true, root: decoded };
}

/** The `include` field as a list — VS Code accepts a string or an array. */
function includeList(root: Record<string, unknown>): readonly string[] {
  const raw = root["include"];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
    return out;
  }
  return [];
}

/**
 * Resolve one include against the declaring file's directory and
 * normalize (`.`/`..` collapse, separators unified) — the read path AND
 * the cycle-guard key. Returns null when the result escapes the themes
 * root (`rootBoundary`, a normalized rootDir WITH its trailing slash),
 * so containment happens before any read (#2441). Containment is LEXICAL
 * (the same normalizePath as the cycle-guard key): a symlink inside the
 * root that points past it still reads through — shortcut: no
 * canonicalize, fine while includes come from quasi-trusted user themes
 * on a local fs; upgrade if a symlinked include ever matters.
 */
function joinIncludePath(
  rootBoundary: string,
  fromPath: string,
  include: string,
): string | null {
  const abs =
    include.startsWith("/") || /^[A-Za-z]:[\\/]/.test(include);
  const resolved = normalizePath(abs ? include : dirOf(fromPath) + include);
  return resolved.startsWith(rootBoundary) ? resolved : null;
}

/** m3: the cycle-guard key — a drive path folds its case (on Windows
 * "C:/Themes/a.json" and "c:/themes/A.json" name the same file, so the
 * key lower-cases the whole drive path; fine on a case-insensitive fs,
 * and the read path itself keeps its original case). */
function keyOf(path: string): string {
  return /^[A-Za-z]:[\\/]/.test(path) ? path.toLowerCase() : path;
}

function dirOf(path: string): string {
  const norm = path.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i >= 0 ? norm.slice(0, i + 1) : "";
}

function normalizePath(path: string): string {
  const norm = path.replace(/\\/g, "/");
  // m3: the drive letter is a PREFIX, not a path segment — a ".." walk
  // used to pop "C:" off "C:/a/../../b".
  const drive = /^[A-Za-z]:/.test(norm) ? norm.slice(0, 2) : null;
  const rest = drive != null ? norm.slice(2) : norm;
  const leadingSlash = rest.startsWith("/");
  const out: string[] = [];
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  const joined = out.join("/");
  if (drive != null) return `${drive}/${joined}`; // "C:/…" keeps its drive form
  return leadingSlash ? `/${joined}` : joined;
}

/** Per-key object merge; arrays and scalars replace (`over` wins). */
function deepMerge(
  base: Readonly<Record<string, unknown>>,
  over: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const prev = out[key];
    out[key] =
      isRecord(prev) && isRecord(value) ? deepMerge(prev, value) : value;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != null && !Array.isArray(value);
}