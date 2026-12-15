<script setup lang="ts">
import { computed } from "vue";
import { storeToRefs } from "pinia";
import { useGridStagingStore } from "../stores/gridStaging";
import QueryaButton from "./QueryaButton.vue";

const staging = useGridStagingStore();
const {
  isDirty,
  changeCount,
  saving,
  applyError,
  canApply,
  selectedRowIndex,
  target,
} = storeToRefs(staging);

const hasTarget = computed(() => !!target.value);
const hasSelection = computed(
  () =>
    selectedRowIndex.value != null &&
    selectedRowIndex.value >= 0 &&
    selectedRowIndex.value < staging.rowCount,
);
const selectedDeleted = computed(
  () =>
    hasSelection.value &&
    staging.rowStatus(selectedRowIndex.value!) === "deleted",
);

function onRevert() {
  staging.revertAll();
}

function onApply() {
  // #2087: the reviewed apply — the DML preview dialog (editable script,
  // Flutter dml_preview_dialog parity) gates the statements. #2539: the
  // reload rides the store's appliedCount token, not an emit chain.
  void staging.applyChangesReviewed();
}
</script>

<template>
  <div
    class="staging-bar q-glass-bar"
    data-testid="grid-staging-toolbar"
    :data-dirty="isDirty ? 'true' : 'false'"
  >
    <div class="row-actions">
      <QueryaButton
        variant="ghost"
        size="sm"
        data-testid="staging-add-row"
        :disabled="saving || !hasTarget"
        title="Add new row"
        @click="staging.addRow()"
      >
        Add Row
      </QueryaButton>
      <QueryaButton
        variant="ghost"
        size="sm"
        :tone="hasSelection && !selectedDeleted ? 'destructive' : 'normal'"
        data-testid="staging-delete-row"
        :disabled="saving || !hasSelection"
        :title="
          selectedDeleted
            ? 'Restore marked row'
            : hasSelection
              ? 'Mark row for deletion'
              : 'Select a row to delete'
        "
        @click="staging.toggleDeleteSelected()"
      >
        {{ selectedDeleted ? "Restore Row" : "Delete Row" }}
      </QueryaButton>
    </div>

    <div class="commit">
      <!-- Persistent polite live region: the error, the save busy state and
           the pending count are announced instead of silently swapped in
           (#2145). The visible busy affordance is the apply button's own
           spinner (QueryaButton loading), so the speech copy is sr-only. -->
      <span class="commit-status" aria-live="polite">
        <span v-if="applyError" class="err" :title="applyError">{{
          applyError
        }}</span>
        <span v-if="saving" class="sr-only">Saving…</span>
        <span v-if="isDirty" class="badge" data-testid="staging-pending-badge">
          {{ changeCount }} pending
        </span>
      </span>
      <QueryaButton
        v-if="isDirty"
        variant="secondary"
        size="sm"
        data-testid="staging-revert"
        :disabled="saving"
        title="Discard all pending edits"
        @click="onRevert"
      >
        Revert All
      </QueryaButton>
      <QueryaButton
        v-if="isDirty"
        variant="primary"
        size="sm"
        data-testid="staging-apply"
        :disabled="!canApply"
        :loading="saving"
        :title="
          !target
            ? 'Open a table to save changes'
            : !target.primaryKeys.length
              ? 'Primary key required to save'
              : 'Save changes'
        "
        @click="onApply"
      >
        Save Changes
      </QueryaButton>
    </div>
  </div>
</template>

<style scoped>
.staging-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 38px;
  padding: 0 8px 0 6px;
  flex-shrink: 0;
  /* Glass chrome (#2612 wave 1) — material rides `.q-glass-bar`. */
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
}

.row-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  flex: 1;
  overflow-x: auto;
}

.commit {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--q-accent, #22d3ee) 22%, transparent);
  color: var(--q-foreground);
}

/* Error copy — --q-danger is a token now (#2145), no hex fallback. */
.err {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--q-danger);
}

/* Live-region wrapper for the commit cluster; keeps the old .commit gap
   rhythm between status text, badge and buttons. */
.commit-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
</style>
