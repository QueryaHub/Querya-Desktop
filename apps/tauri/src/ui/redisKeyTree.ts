import type { RedisKeyMeta } from "../api/redis";
import { userCollator } from "../lib/collator";

/**
 * The Redis key tree engine (#2089) — a port of Flutter's
 * `redis_key_tree_engine.dart`: keys group into virtual folders by the
 * delimiter (default `:`), every folder carries its subtree's key count,
 * and siblings sort case-insensitively.
 */

/** A virtual folder over a delimiter segment ('user' of 'user:100:…'). */
export type KeyTreeFolder = {
  /** The segment name of this folder (e.g. 'user', '100'). */
  name: string;
  /** Full path prefix including the delimiter ('user:', 'user:100:'). */
  fullPrefix: string;
  folders: KeyTreeFolder[];
  /** Key leaves directly inside this folder. */
  leaves: KeyTreeLeaf[];
  /** Total count of keys in this subtree (direct + nested leaves). */
  totalKeyCount: number;
};

/** A single key leaf; `name` is the segment (parity: an empty trailing
 * segment renders '(empty)'). */
export type KeyTreeLeaf = {
  name: string;
  meta: RedisKeyMeta;
};

export type KeyTree = {
  rootFolders: KeyTreeFolder[];
  rootLeaves: KeyTreeLeaf[];
  delimiter: string;
};

/** One rendered row of the flattened tree (parity:
 * `_buildVisibleTreeItems`) — the list windows over these. The id is
 * kind-namespaced (review round): a key like 'user:' makes its leaf's
 * full key equal its parent folder's prefix — the v-for keys must not
 * collide. */
export type KeyTreeRow =
  | {
      kind: "folder";
      id: string;
      folder: KeyTreeFolder;
      depth: number;
      expanded: boolean;
    }
  | {
      kind: "leaf";
      id: string;
      leaf: KeyTreeLeaf;
      depth: number;
    };

type MutableFolder = {
  name: string;
  fullPrefix: string;
  subfolders: Map<string, MutableFolder>;
  leaves: KeyTreeLeaf[];
};

/** Sorts by lowercased name once per item (the Flutter #1551 fix: the
 * comparator must not re-lowercase per comparison). The comparison rides
 * the shared collator (#2729) — code-unit `<` (the old Dart-compareTo
 * parity) agreed with the engine but broke on CJK/accented names.
 * Collator-equal names fall back to a code-unit tie-break so the order
 * is total (the engine's scan order must not leak into the tree). */
function sortByLowerName<T>(items: T[], nameOf: (item: T) => string): T[] {
  return [...items]
    .map((item) => ({ lower: nameOf(item).toLowerCase(), item }))
    .sort(
      (a, b) =>
        userCollator.compare(a.lower, b.lower) ||
        (a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : 0),
    )
    .map((keyed) => keyed.item);
}

/** Builds the folder hierarchy by grouping `metas` by `delimiter`. An
 * empty delimiter places every key at the root (engine parity). */
export function buildKeyTree(
  metas: readonly RedisKeyMeta[],
  delimiter = ":",
): KeyTree {
  if (!delimiter) {
    const rootLeaves = sortByLowerName(
      metas.map((meta) => ({ name: meta.key, meta })),
      (leaf) => leaf.name,
    );
    return { rootFolders: [], rootLeaves, delimiter };
  }

  const rootMap = new Map<string, MutableFolder>();
  const rootLeaves: KeyTreeLeaf[] = [];

  for (const meta of metas) {
    const label = meta.key;
    let next = label.indexOf(delimiter);
    if (next < 0) {
      rootLeaves.push({ name: label, meta });
      continue;
    }

    // Example: 'user:100:profile' with ':' -> folders 'user' and '100',
    // leaf 'profile'. A folder's full prefix is the label up to and
    // including its delimiter (engine parity).
    let currentMap = rootMap;
    let currentFolder: MutableFolder | undefined;
    let start = 0;

    while (next >= 0) {
      const seg = label.substring(start, next);
      const prefixEnd = next + delimiter.length;
      let folder = currentMap.get(seg);
      if (!folder) {
        folder = {
          name: seg,
          fullPrefix: label.substring(0, prefixEnd),
          subfolders: new Map(),
          leaves: [],
        };
        currentMap.set(seg, folder);
      }
      currentFolder = folder;
      currentMap = folder.subfolders;
      start = prefixEnd;
      next = label.indexOf(delimiter, start);
    }

    const rawLeaf = label.substring(start);
    currentFolder?.leaves.push({
      name: rawLeaf === "" ? "(empty)" : rawLeaf,
      meta,
    });
  }

  const sortedRootLeaves = sortByLowerName(rootLeaves, (leaf) => leaf.name);

  function convertFolders(map: Map<string, MutableFolder>): KeyTreeFolder[] {
    const names = sortByLowerName([...map.keys()], (name) => name);
    const folders = names.map<KeyTreeFolder>((name) => {
      const mf = map.get(name)!;
      return {
        name: mf.name,
        fullPrefix: mf.fullPrefix,
        folders: convertFolders(mf.subfolders),
        leaves: sortByLowerName(mf.leaves, (leaf) => leaf.name),
        totalKeyCount: 0,
      };
    });
    // Counts are subtree totals, so they are only final after the
    // children exist (Flutter's lazy `late final totalKeyCount`).
    for (const folder of folders) {
      folder.totalKeyCount =
        folder.leaves.length +
        folder.folders.reduce((sum, sub) => sum + sub.totalKeyCount, 0);
    }
    return folders;
  }

  return {
    rootFolders: convertFolders(rootMap),
    rootLeaves: sortedRootLeaves,
    delimiter,
  };
}

/** Every folder prefix in the tree — the expand-all set (parity:
 * `_collectAllFolderPrefixes`). */
export function collectFolderPrefixes(
  folders: readonly KeyTreeFolder[],
): Set<string> {
  const out = new Set<string>();
  const add = (folder: KeyTreeFolder) => {
    out.add(folder.fullPrefix);
    for (const sub of folder.folders) add(sub);
  };
  for (const folder of folders) add(folder);
  return out;
}

/** Flattens the tree into the rows the list renders: a folder row, then
 * — when expanded — its subfolders and direct leaves at depth+1; root
 * leaves come last (parity: `_buildVisibleTreeItems`). */
export function flattenKeyTreeRows(
  tree: KeyTree,
  expandedFolders: ReadonlySet<string>,
): KeyTreeRow[] {
  const rows: KeyTreeRow[] = [];

  function addFolder(folder: KeyTreeFolder, depth: number) {
    const isExpanded = expandedFolders.has(folder.fullPrefix);
    rows.push({
      kind: "folder",
      id: `folder:${folder.fullPrefix}`,
      folder,
      depth,
      expanded: isExpanded,
    });
    if (!isExpanded) return;
    for (const sub of folder.folders) addFolder(sub, depth + 1);
    for (const leaf of folder.leaves) {
      rows.push({
        kind: "leaf",
        id: `leaf:${leaf.meta.key}`,
        leaf,
        depth: depth + 1,
      });
    }
  }

  for (const folder of tree.rootFolders) addFolder(folder, 0);
  for (const leaf of tree.rootLeaves) {
    rows.push({ kind: "leaf", id: `leaf:${leaf.meta.key}`, leaf, depth: 0 });
  }
  return rows;
}