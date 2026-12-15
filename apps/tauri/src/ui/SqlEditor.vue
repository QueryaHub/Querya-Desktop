<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { Compartment, EditorState } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { sql } from "@codemirror/lang-sql";
import {
  buildEditorHighlightStyle,
  currentEditorTheme,
} from "../theme/editorHighlightStyle";
import { subscribeThemeChanges } from "./glide/queryaGlideTheme";

const props = withDefaults(
  defineProps<{
    modelValue: string;
    disabled?: boolean;
    /** #2091: the MQL console reuses this editor for non-SQL statements —
     * the copy defaults stay the SQL one. */
    placeholder?: string;
    ariaLabel?: string;
  }>(),
  {
    disabled: false,
    placeholder: "SELECT …  (Ctrl/Cmd+Enter to run)",
    ariaLabel: "SQL editor — Ctrl/Cmd+Enter to run",
  },
);

/** #2077: Ctrl/Cmd+Enter runs the statement at the caret; F5 /
 * Ctrl+Shift+Enter runs the whole script statement by statement (the
 * Flutter workspace's two execute modes). */
export type SqlRunMode = "statement" | "script";

const emit = defineEmits<{
  "update:modelValue": [string];
  run: [mode: SqlRunMode];
  /** #2080: Shift+Alt+F landed on the editor — the host decides what
   * "Format" means (the Flutter workspace-level binding, ported). */
  format: [];
  /** #2081: Ctrl/Cmd+H — the host opens the query history dialog. */
  history: [];
}>();

const host = ref<HTMLDivElement | null>(null);
let view: EditorView | null = null;
const editable = new Compartment();

/* #2384: the syntax HighlightStyle lives in its own Compartment so a theme
 * swap reconfigures it without rebuilding the view. */
const syntax = new Compartment();
function syntaxExtension() {
  return syntaxHighlighting(buildEditorHighlightStyle(currentEditorTheme()));
}

/* #2384/#1358: the compartment swap is scheduled at the END of the theme
 * fade window — withThemeFade publishes its duration as `--q-theme-dur` on
 * the root before mutating `data-theme`, and #2288-style jank comes from
 * doing view work per fade frame instead of once on the final frame. */
let unsubTheme: (() => void) | null = null;
let pendingSwap: number | undefined;
function onThemeChange() {
  const durMs =
    parseFloat(document.documentElement.style.getPropertyValue("--q-theme-dur")) ||
    0;
  window.clearTimeout(pendingSwap);
  pendingSwap = window.setTimeout(() => {
    view?.dispatch({ effects: syntax.reconfigure(syntaxExtension()) });
  }, durMs);
}

const theme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "13px",
    backgroundColor: "var(--q-surface)",
    color: "var(--q-foreground)",
  },
  ".cm-content": {
    fontFamily: "var(--q-font-mono)",
    caretColor: "var(--q-primary)",
    padding: "8px 0",
  },
  ".cm-gutters": {
    backgroundColor: "var(--q-sidebar-bg)",
    color: "var(--q-muted-foreground)",
    borderRight:
      "1px solid color-mix(in srgb, var(--q-border) 60%, transparent)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--q-primary) 8%, transparent)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor:
      "color-mix(in srgb, var(--q-primary) 28%, transparent) !important",
  },
});

function getRunnableSql(): string {
  if (!view) return props.modelValue;
  const sel = view.state.selection.main;
  if (!sel.empty) return view.state.sliceDoc(sel.from, sel.to);
  return view.state.doc.toString();
}

/** #2293 G8/S8: the last text this editor emitted — the v-model echo
 * arrives back as a prop with the same string, and without the marker
 * the prop watch pays a SECOND full doc.toString() per keystroke to
 * discover the equality. */
let lastEmitted: string | null = null;

function emitDocText(text: string) {
  lastEmitted = text;
  emit("update:modelValue", text);
}

function run(mode: SqlRunMode = "statement") {
  emitDocText(view?.state.doc.toString() ?? props.modelValue);
  emit("run", mode);
}

/** #2077: the run scope — the whole text plus the selection, so the host can
 * split it into statements (statement-at-cursor vs whole-script modes). */
function getRunScope(): {
  text: string;
  selected: boolean;
  from: number;
  to: number;
  caret: number;
} {
  if (!view) {
    const text = props.modelValue;
    return { text, selected: false, from: 0, to: text.length, caret: text.length };
  }
  const sel = view.state.selection.main;
  return {
    text: view.state.doc.toString(),
    selected: !sel.empty,
    from: sel.from,
    to: sel.to,
    caret: sel.head,
  };
}

onMounted(() => {
  if (!host.value) return;
  view = new EditorView({
    parent: host.value,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        lineNumbers(),
        history(),
        sql(),
        theme,
        syntax.of(syntaxExtension()),
        // The CM6 textbox is otherwise unnamed; the placeholder vanishes
        // once the editor has content, so the label carries the hint too
        // (#2146).
        EditorView.contentAttributes.of({ "aria-label": props.ariaLabel }),
        placeholder(props.placeholder),
        editable.of(EditorView.editable.of(!props.disabled)),
        keymap.of([
          {
            key: "Mod-Enter",
            run: () => {
              run("statement");
              return true;
            },
          },
          // #2077: the Flutter whole-script bindings — F5 and
          // Ctrl/Cmd+Shift+Enter run the script statement by statement.
          {
            key: "F5",
            run: () => {
              run("script");
              return true;
            },
          },
          {
            key: "Shift-Mod-Enter",
            run: () => {
              run("script");
              return true;
            },
          },
          // #2080: the Flutter workspace's Shift+Alt+F format binding.
          // CM6 matches the browser's event.key case-sensitively ("F"
          // with Shift held), and macOS Option+F types ƒ.
          {
            key: "Shift-Alt-F",
            run: () => {
              emit("format");
              return true;
            },
          },
          {
            key: "Shift-Alt-ƒ",
            run: () => {
              emit("format");
              return true;
            },
          },
          // #2081: the Flutter workspace's Ctrl+H / Cmd+H history binding
          // (#2080's format precedent — the host opens the dialog).
          {
            key: "Mod-h",
            run: () => {
              emit("history");
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) emitDocText(u.state.doc.toString());
        }),
      ],
    }),
  });
  unsubTheme = subscribeThemeChanges(onThemeChange);
});

watch(
  () => props.modelValue,
  (next) => {
    if (!view) return;
    // #2293 G8: the editor's own emit echoed back — no second toString.
    if (next === lastEmitted) return;
    const cur = view.state.doc.toString();
    if (next !== cur) {
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: next },
      });
    }
    // An external change lands: the next echo compares against real text.
    lastEmitted = null;
  },
);

watch(
  () => props.disabled,
  (disabled) => {
    view?.dispatch({
      effects: editable.reconfigure(EditorView.editable.of(!disabled)),
    });
  },
);

onBeforeUnmount(() => {
  unsubTheme?.();
  unsubTheme = null;
  window.clearTimeout(pendingSwap);
  view?.destroy();
  view = null;
});

/** #2078: the Flutter workspace collapses the caret onto the failed
 * statement when a script stops at an error — the host calls this with the
 * statement's document offset. */
function reveal(offset: number) {
  if (!view) return;
  const pos = Math.min(Math.max(0, offset), view.state.doc.length);
  view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos),
  });
}

defineExpose({ getRunnableSql, getRunScope, run, reveal });
</script>

<template>
  <div ref="host" class="sql-editor" data-testid="sql-editor" />
</template>

<style scoped>
.sql-editor {
  height: 100%;
  min-height: 120px;
  overflow: hidden;
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  border-radius: var(--q-radius-control);
  background: var(--q-surface);
}
</style>
