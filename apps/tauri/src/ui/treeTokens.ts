/**
 * Tree icon pixel sizes — Flutter `QueryaIconSizes` (tree subset, #2063).
 *
 * Shared by the connection sidebar (ConnectionsPanel.vue) and the object
 * tree (SqlObjectTreeNodes.vue) so one constant feeds both trees, the way
 * `QueryaTreeTokens` feeds every Flutter tree builder. Metric/color tokens
 * live in `styles/tokens.css` (`--q-tree-*`); these are the sizes that
 * reach components as props.
 */

/** Leaf-row glyph (table name, view name, …) — `treeLeaf`. */
export const TREE_ICON_LEAF = 12;

/** Group / schema / default tree-row glyph — `treeGroup`. */
export const TREE_ICON_GROUP = 13;

/** Expand chevron inside tree rows — `treeExpand`. */
export const TREE_ICON_EXPAND = 13;

/** Database / connection-level tree nodes — `treeConnection` (MySQL db rows
 * carry the database chrome: pg_tree.dart:142, mysql.dart:461). */
export const TREE_ICON_DB = 14;

/** Inline tree error indicator — `treeError` (TreeLoadError icon). */
export const TREE_ICON_ERROR = 14;

/** Expand chevron on connection / folder headers in the sidebar — `sidebarExpand`. */
export const SIDEBAR_ICON_EXPAND = 16;

/** Connection-type icon / logo on sidebar header rows — `sidebarConnectionIcon`. */
export const SIDEBAR_ICON_CONNECTION = 16;

/** Menu / dialog leading icons — `menuLeading` (querya_icon_sizes.dart:24-25).
 * First consumers are the deferred NoSQL context menus (#2063 tree port):
 * every QueryaMenuItem leading icon in connections_panel_mongo.dart:651-692
 * (Open / Copy name / Refresh / Drop collection) is sized 18. */
export const MENU_ICON_LEADING = 18;