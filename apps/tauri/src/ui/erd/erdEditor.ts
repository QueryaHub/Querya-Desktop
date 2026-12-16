/**
 * What the user has done to a diagram, apart from where the cards are:
 * the marked tables, density, groups, notes and saved views — the
 * `ErdViewController` parity (#1690): no widgets and no layout geometry,
 * so each rule is a plain method a unit test can call. The canvas owns the
 * flow and the viewport and asks this for the rest; mutators change the
 * state and the canvas decides when to rebuild and to save.
 */
import type { ErdSchema } from "../../api/connection";
import {
  addTablesToGroup,
  emptyLayout,
  erdSchemaGroups,
  groupOf,
  type ErdDetail,
  type ErdGroupDoc,
  type ErdNoteDoc,
  type ErdPoint,
  type ErdSavedLayoutDoc,
  type ErdSavedViewDoc,
  nextNoteId,
  nextNameNumber,
  showingAll,
  ungroupTables,
  viewAsLayout,
  withNewGroup,
  withViews,
} from "./erdModel";

export class ErdEditor {
  detail: ErdDetail = "all";
  collapsed = new Set<string>();
  hidden = new Set<string>();
  headerColors = new Map<string, string>();

  /** Tables marked with Shift / Ctrl / Cmd + click, to be grouped. */
  marked = new Set<string>();

  /** The user's table groups, saved with the layout. */
  groups: ErdGroupDoc[] = [];

  /** Sticky notes on the canvas, saved with the layout. */
  notes: ErdNoteDoc[] = [];

  /** Saved views, the one the user is in, and the *All tables* state. */
  views: ErdSavedViewDoc[] = [];
  activeView: string | null = null;
  base: ErdSavedLayoutDoc = emptyLayout();

  // ---- Groups --------------------------------------------------------------

  /** The user's groups, then one per schema for the tables in none when the
   * diagram spans several schemas. */
  allGroups(schema: ErdSchema | null): ErdGroupDoc[] {
    if (schema == null) return [...this.groups];
    return [
      ...this.groups,
      ...erdSchemaGroups(
        schema.tables.map((t) => t.name),
        this.groups,
      ),
    ];
  }

  groupOf(table: string): ErdGroupDoc | null {
    return groupOf(this.groups, table);
  }

  /** Groups `tables` under `name`, taking them out of other groups, and
   * clears the marks. Returns the id of the new group. */
  createGroup(
    tables: Set<string>,
    tableNames: string[],
    name: string,
    note?: string | null,
  ): string {
    this.groups = withNewGroup(this.groups, tables, tableNames, name, note);
    this.marked.clear();
    return this.groups[this.groups.length - 1]!.id;
  }

  /** Adds `tables` to the group `id`; the marks go when the group exists. */
  addToGroup(id: string, tables: Set<string>): void {
    this.groups = addTablesToGroup(this.groups, id, tables);
    if (this.groups.some((g) => g.id === id)) this.marked.clear();
  }

  updateGroup(id: string, change: (g: ErdGroupDoc) => ErdGroupDoc): boolean {
    const i = this.groups.findIndex((g) => g.id === id);
    if (i < 0) return false;
    this.groups[i] = change(this.groups[i]!);
    return true;
  }

  ungroup(id: string): void {
    this.groups = this.groups.filter((g) => g.id !== id);
  }

  removeFromGroup(table: string): void {
    this.groups = ungroupTables(this.groups, new Set([table]));
  }

  nextGroupName(): string {
    return `Group ${nextNameNumber(this.groups)}`;
  }

  // ---- Marks, density, colours --------------------------------------------

  toggleMarked(table: string): void {
    if (this.marked.delete(table)) return;
    this.marked.add(table);
  }

  toggleCollapsed(table: string): void {
    if (this.collapsed.delete(table)) return;
    this.collapsed.add(table);
  }

  /** Hides a table from the diagram. */
  hide(table: string): void {
    this.hidden.add(table);
    this.marked.delete(table);
  }

  /** `slot` null puts the table back to the default header colour. */
  setHeaderColor(table: string, slot: string | null): void {
    if (slot == null) {
      this.headerColors.delete(table);
    } else {
      this.headerColors.set(table, slot);
    }
  }

  /** Applies the state a document holds: what is collapsed and hidden, the
   * detail, groups and notes. Header colours belong to the diagram, so a
   * view switch leaves them (`colours` false). */
  applyState(s: ErdSavedLayoutDoc, colours: boolean): void {
    this.collapsed = new Set(s.collapsed);
    this.hidden = new Set(s.hidden);
    this.detail = s.detail;
    if (colours) {
      this.headerColors = new Map(Object.entries(s.headerColors));
    }
    this.groups = s.groups.map((g) => ({ ...g, tables: [...g.tables] }));
    this.notes = s.notes.map((n) => ({ ...n }));
  }

  // ---- Notes ---------------------------------------------------------------

  addNote(note: ErdNoteDoc): void {
    this.notes.push(note);
  }

  nextNoteId(): string {
    return nextNoteId(this.notes);
  }

  updateNote(id: string, change: (n: ErdNoteDoc) => ErdNoteDoc): boolean {
    const i = this.notes.findIndex((n) => n.id === id);
    if (i < 0) return false;
    this.notes[i] = change(this.notes[i]!);
    return true;
  }

  deleteNote(id: string): void {
    this.notes = this.notes.filter((n) => n.id !== id);
  }

  /** Moves the notes attached to a table by what the table moved, from
   * `before` to `after` positions. The canvas moves the note NODES during a
   * drag; this keeps the documents in step for a save. */
  followTables(
    before: Record<string, ErdPoint>,
    after: Record<string, ErdPoint>,
  ): void {
    if (this.notes.every((n) => n.attachedTo == null)) return;
    for (let i = 0; i < this.notes.length; i++) {
      const t = this.notes[i]!.attachedTo;
      if (t == null) continue;
      const a = before[t];
      const b = after[t];
      if (a == null || b == null || (a.x === b.x && a.y === b.y)) continue;
      const n = this.notes[i]!;
      this.notes[i] = {
        ...n,
        x: n.x + (b.x - a.x),
        y: n.y + (b.y - a.y),
      };
    }
  }

  // ---- Saved views ---------------------------------------------------------

  viewById(id: string | null): ErdSavedViewDoc | null {
    for (const v of this.views) {
      if (v.id === id) return v;
    }
    return null;
  }

  /** Renames the view `id`; false when there is none. */
  renameView(id: string, name: string): boolean {
    const i = this.views.findIndex((v) => v.id === id);
    if (i < 0) return false;
    this.views[i] = { ...this.views[i]!, name };
    return true;
  }

  removeView(id: string): void {
    this.views = this.views.filter((v) => v.id !== id);
  }

  /** What the diagram shows and how it is arranged right now. */
  snapshot(
    positions: Record<string, ErdPoint>,
    scale: number,
    translation: ErdPoint,
  ): ErdSavedLayoutDoc {
    return {
      // #2705: deep-copy the POINTS, not just the record — the canvas hands
      // this a live positions record whose points are mutated in place per
      // drag frame, and the doc serializes asynchronously after the snapshot.
      positions: Object.fromEntries(
        Object.entries(positions).map(([k, p]) => [k, { ...p }]),
      ),
      collapsed: [...this.collapsed],
      hidden: [...this.hidden],
      detail: this.detail,
      scale,
      translation: { ...translation },
      headerColors: Object.fromEntries(this.headerColors),
      groups: this.groups.map((g) => ({ ...g, tables: [...g.tables] })),
      notes: this.notes.map((n) => ({ ...n })),
      views: [],
      activeView: null,
    };
  }

  /** Writes `current` to where it belongs: the active view, or the
   * diagram's own (*All tables*) state. `tableNames` keeps the view's
   * tables in step with what is hidden. */
  capture(current: ErdSavedLayoutDoc, tableNames: string[]): void {
    const i = this.views.findIndex((v) => v.id === this.activeView);
    if (i < 0) {
      this.base = current;
      return;
    }
    const shown = new Set(this.hidden);
    this.views[i] = {
      id: this.views[i]!.id,
      name: this.views[i]!.name,
      tables: tableNames.filter((t) => !shown.has(t)),
      layout: current,
    };
  }

  /** The document to store: the diagram's own state with its views and the
   * header colours as they are now. */
  toStore(): ErdSavedLayoutDoc {
    return withViews(this.base, [...this.views], this.activeView, {
      ...Object.fromEntries(this.headerColors),
    });
  }

  /** The state to show for the view `id` (null: *All tables*). */
  stateOfView(id: string | null, tableNames: string[]): ErdSavedLayoutDoc | null {
    if (id == null) return this.base;
    const view = this.viewById(id);
    return view == null ? null : viewAsLayout(view, tableNames, Object.fromEntries(this.headerColors));
  }

  /** Saves what the diagram shows as a new view named `name` and moves into
   * it. Call `capture` first. */
  addViewFromCurrent(
    name: string,
    current: ErdSavedLayoutDoc,
    tableNames: string[],
  ): string {
    const fromAll = this.viewById(this.activeView) == null;
    // The tables hidden by hand now belong to the view; All tables shows
    // every table, always.
    if (fromAll) this.base = showingAll(this.base);
    let n = this.views.length + 1;
    while (this.views.some((v) => v.id === `v${n}`)) {
      n++;
    }
    const id = `v${n}`;
    const hidden = new Set(this.hidden);
    this.views.push({
      id,
      name,
      tables: tableNames.filter((t) => !hidden.has(t)),
      layout: current,
    });
    this.activeView = id;
    return id;
  }

  /** Loads a stored document: the base, the views and the view the user
   * was left in. Returns the state to show — the active view's, or the
   * document's own — for `tableNames` of the freshly loaded catalog. */
  load(stored: ErdSavedLayoutDoc, tableNames: string[]): ErdSavedLayoutDoc {
    this.base = stored;
    this.views = stored.views;
    this.activeView = stored.activeView;
    const view = this.viewById(this.activeView);
    return view == null
      ? stored
      : viewAsLayout(view, tableNames, stored.headerColors);
  }
}