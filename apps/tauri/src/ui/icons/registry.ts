/**
 * Semantic Querya icons — Material Symbols Rounded ligatures.
 * Names and glyphs mirror Flutter `lib/core/ui/querya_icons.dart`
 * (`Icons.*_rounded` → Material Symbols Rounded).
 */
export const QUERYA_ICONS = {
  // Chrome
  sidebar: "view_sidebar",
  settings: "settings",
  search: "search",
  info: "info",
  keyboard: "keyboard",
  puzzle: "extension",
  refresh: "refresh",
  /** Flutter `Icons.timer_outlined` (status-bar duration metric). */
  timer: "timer",
  /** Flutter `Icons.lock_outline_rounded` (read-only badge). */
  lock: "lock_outline",
  /** Flutter `Icons.table_rows_rounded` (rows/cols metric). */
  rows: "table_rows",
  chevronRight: "chevron_right",
  chevronDown: "expand_more",
  arrowLeft: "arrow_back",
  /** Flutter `Icons.arrow_upward_rounded` / `arrow_downward_rounded`
   * (the groupings sort-direction button, #2085). */
  arrowUp: "arrow_upward",
  arrowDown: "arrow_downward",
  house: "home",
  user: "person",
  sparkles: "auto_awesome",
  layout: "dashboard",
  error: "error_outline",
  /** Flutter `Icons.link_rounded` — the from-URL dialog's idle glyph. */
  link: "link",
  /** Flutter `Icons.check_circle_outline_rounded` — a parsed URI. */
  checkCircle: "check_circle",
  /** Flutter `Icons.task_alt_rounded` — the parsed-row preview chip. */
  taskAlt: "task_alt",

  // Palette commands (#2099) — Flutter QueryaCommand.icon parity
  /** Flutter `Icons.add_rounded` (New Connection). */
  add: "add",
  /** Flutter `Icons.close_rounded` (Close Current Tab). */
  close: "close",
  /** Flutter `Icons.close_fullscreen_rounded` (Close Active Workspace). */
  closeFullscreen: "close_fullscreen",
  /** Flutter `Icons.link_off_rounded` (Disconnect). */
  linkOff: "link_off",
  /** Flutter `Icons.play_arrow_rounded` (Execute Query). */
  playArrow: "play_arrow",
  /** Flutter `Icons.terminal_rounded` (the Redis CLI console toggle). */
  terminal: "terminal",
  /** Flutter `Icons.copy_rounded` (copy a console entry's output). */
  copy: "content_copy",
  /** Flutter `Icons.open_in_new_rounded` (history row → new tab). */
  openInNew: "open_in_new",
  /** Flutter `Icons.unfold_more_rounded` (expand all tree folders). */
  unfoldMore: "unfold_more",
  /** Flutter `Icons.unfold_less_rounded` (collapse all tree folders). */
  unfoldLess: "unfold_less",
  /** Flutter `Icons.view_list_rounded` (the Flat view-mode segment). */
  viewList: "view_list",
  /** Flutter `Icons.account_tree_rounded` (the Tree view-mode segment). */
  accountTree: "account_tree",
  /** Flutter `Icons.add_box_outlined` (New Query Tab). */
  addBox: "add_box",
  /** Flutter `Icons.backspace_outlined` (Clear Editor). */
  backspace: "backspace",
  /** Flutter `Icons.download_rounded` (Save Export File). */
  download: "download",
  /** Flutter `Icons.save_outlined` (Apply Staged Edits). */
  save: "save",
  /** Flutter `Icons.contrast` (Toggle Dark/Light Theme). */
  contrast: "contrast",
  /** Flutter `Icons.system_update_alt_rounded` (Check for Updates). */
  systemUpdateAlt: "system_update_alt",
  /** Demo playground — Tauri-only entry, no Flutter counterpart. */
  science: "science",

  // Connections / drivers (Material fallbacks; PNGs via QueryaDriverIcon)
  database: "storage",
  server: "dns",
  hardDrive: "storage",
  folder: "folder",
  folderOpen: "folder_open",
  demo: "auto_awesome",
  /** Flutter `connectionIcon('mongodb')` */
  mongo: "eco",
  /** Flutter `connectionIcon('redis')` */
  redis: "memory",
  /** Flutter `connectionIcon('sqlite')` */
  sqlite: "folder_open",

  // Schema tree — Flutter QueryaIcons
  schema: "diamond",
  schemas: "account_tree",
  network: "hub",
  /** Flutter `tableLeaf` */
  table: "grid_on",
  /** Flutter `tableGroup` */
  tableGroup: "table_chart",
  /** ERD card header icon — `table_chart_outlined` (erd_table_card.dart:147). */
  tableChartOutlined: "table_chart_outlined",
  /** Flutter `Icons.filter_alt_rounded` → the rounded woff2's `filter_alt`
   * ligature (Toggle Quick Filter, #2084). */
  filterAlt: "filter_alt",
  /** ERD primary-key marker — `key_rounded` (erd_table_card.dart:216). */
  erdKey: "key",
  /** ERD foreign-key marker — `link_rounded` (erd_table_card.dart:221). */
  erdLink: "link",
  /** ERD column-comment marker — `notes_rounded` (erd_table_card.dart:257). */
  erdColumnComment: "notes",
  /* ERD editor (#2093) — Flutter toolbar/menu glyphs. */
  /** Flutter `Icons.sticky_note_2_outlined` (the Note button). */
  erdNote: "sticky_note_2",
  /** Flutter `Icons.notes_rounded` (a group's note tooltip). */
  erdGroupNote: "notes",
  /** Flutter `Icons.schema_outlined` (a schema group's title). */
  erdSchemaGlyph: "schema",
  /** Flutter `Icons.bookmarks_outlined` (the views menu). */
  erdViews: "bookmarks",
  /** Flutter `Icons.bookmark_add_outlined` (Save as new view…). */
  erdViewAdd: "bookmark_add",
  /** Flutter `Icons.edit_outlined` (Rename view…). */
  erdViewEdit: "edit",
  /** Flutter `Icons.delete_outline_rounded` (Delete view). */
  erdViewDelete: "delete",
  /** Flutter `Icons.visibility_outlined` (Show N hidden). */
  erdVisibility: "visibility",
  /** Flutter `viewLeaf` */
  view: "view_week",
  /** Flutter `viewGroup` */
  viewGroup: "view_agenda",
  /** Flutter `materializedViewGroup` */
  materializedViewGroup: "dynamic_feed",
  /** Flutter `materializedViewLeaf` */
  materializedView: "layers",
  /** Flutter `functionLeaf` */
  function: "code",
  /** Flutter `functionGroup` */
  functionGroup: "functions",
  /** Flutter `sequenceLeaf` */
  sequence: "looks_one",
  /** Flutter `sequenceGroup` */
  sequenceGroup: "format_list_numbered",
  /** Flutter `indexes` */
  index: "table_rows",
  /** Flutter `triggers` */
  trigger: "bolt",
  /** Flutter `types` */
  type: "category",
  /** Flutter SDUI `columns` */
  column: "view_column",
  extension: "extension",
  binary: "data_object",
  /** #2624 — the Mongo collection leaf: `data_object` (the documents'
   * container), the NoSQL counterpart of the table glyph. */
  collection: "data_object",
  /** #2624 — the Redis key leaf: `key` (the same ligature the ERD's
   * primary-key marker uses). */
  key: "key",
  code: "code",
  boxes: "inventory_2",
  grid: "grid_on",
} as const;

export type QueryaIconName = keyof typeof QUERYA_ICONS;

/** Bundled driver PNGs — same files as Flutter `QueryaIcons.connectionAsset`. */
export function connectionAsset(driver: string): string | null {
  switch (driver) {
    case "postgres":
    case "postgresql":
      return "/drivers/postgresql_icon.png";
    case "mysql":
      return "/drivers/mysql_icon.png";
    case "redis":
      return "/drivers/redis_icon.png";
    case "mongodb":
    case "mongo":
      return "/drivers/mongodb_icon.png";
    default:
      return null;
  }
}
