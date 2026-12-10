<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { Compartment, EditorState } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { sql } from "@codemirror/lang-sql";

const props = withDefaults(
  defineProps<{
    modelValue: string;
    disabled?: boolean;
  }>(),
  { disabled: false },
);

const emit = defineEmits<{
  "update:modelValue": [string];
  run: [];
}>();

const host = ref<HTMLDivElement | null>(null);
let view: EditorView | null = null;
const editable = new Compartment();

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

function run() {
  emitDocText(view?.state.doc.toString() ?? props.modelValue);
  emit("run");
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
        // The CM6 textbox is otherwise unnamed; the placeholder vanishes
        // once the editor has content, so the label carries the hint too
        // (#2146).
        EditorView.contentAttributes.of({
          "aria-label": "SQL editor — Ctrl/Cmd+Enter to run",
        }),
        placeholder("SELECT …  (Ctrl/Cmd+Enter to run)"),
        editable.of(EditorView.editable.of(!props.disabled)),
        keymap.of([
          {
            key: "Mod-Enter",
            run: () => {
              run();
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
  view?.destroy();
  view = null;
});

defineExpose({ getRunnableSql, run });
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
