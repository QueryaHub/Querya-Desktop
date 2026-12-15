<script setup lang="ts">
import { computed } from "vue";
import { Handle, Position, type NodeProps } from "@vue-flow/core";
import { QueryaIcon } from "../icons";
import { chartPalette } from "../../charts/toEchartsOption";
import { columnBadges, columnTip, type ErdTableNodeData } from "./layout";

const props = defineProps<NodeProps<ErdTableNodeData>>();

const table = props.data.table;
const palette = chartPalette();

/** The card is collapsed to its header (#1278 parity — the menu's Collapse). */
const collapsed = computed(() => props.data.collapsed === true);

/** Header tint and icon colour: the picked palette slot, or the accent for
 * a table of the current schema (erd_view.dart:876-882). */
const headerColor = computed(() => {
  const slot = props.data.headerSlot;
  return slot == null
    ? "var(--q-primary)"
    : ((palette[slot] ?? "var(--q-primary)") as string);
});

/** Header tint: palette slot @ 0.10 over the card (erd_table_card.dart:142). */
const headStyle = computed(() => ({
  background: `color-mix(in srgb, ${headerColor.value} 10%, var(--q-card))`,
}));

/** Badge tones — the painter's switch (erd_table_card.dart:274-279). */
function badgeColor(b: string): string {
  if (b === "EN") return palette[4] ?? "var(--q-muted-foreground)";
  if (b === "UQ") return palette[2] ?? "var(--q-muted-foreground)";
  if (b === "AI") return palette[3] ?? "var(--q-muted-foreground)";
  return "var(--q-muted-foreground)";
}
</script>

<template>
  <div
    class="erd-table"
    :class="{ selected }"
    data-testid="erd-table-node"
  >
    <!-- 34px header: palette icon, 13px w600 name, column count (#2070 —
         erd_table_card.dart:140-188). -->
    <header class="head" :style="headStyle">
      <QueryaIcon
        class="head-ico"
        name="tableChartOutlined"
        :size="14"
        aria-hidden="true"
        :style="{ color: headerColor }"
      />
      <span class="name">{{ table.name }}</span>
      <span class="count">{{ table.columns.length }}</span>
    </header>
    <ul v-if="!collapsed" class="cols">
      <li
        v-for="col in table.columns"
        :key="col.name"
        class="col"
        :title="columnTip(col)"
      >
        <Handle
          :id="`in-${col.name}`"
          type="target"
          :position="Position.Left"
          class="handle"
        />
        <span class="markers">
          <QueryaIcon
            v-if="col.isPrimaryKey"
            :size="11"
            name="erdKey"
            title="Primary key"
            :style="{ color: palette[0] }"
          />
          <QueryaIcon
            v-if="col.isForeignKey"
            :size="11"
            name="erdLink"
            title="Foreign key"
            :style="{ color: palette[1] }"
          />
        </span>
        <span class="cname" :class="{ pk: col.isPrimaryKey }">
          {{ col.name }}
        </span>
        <span class="ctype">
          {{ col.dataType }}{{ col.isNullable ? "?" : "" }}
          <!-- A commented column carries the notes glyph (the tooltip's
               `Note:` line is the full text), erd_table_card.dart:255-261. -->
          <QueryaIcon
            v-if="col.comment"
            :size="10"
            name="erdColumnComment"
            :style="{ color: 'var(--q-muted-foreground)' }"
          />
          <span
            v-for="b in columnBadges(col)"
            :key="b"
            class="badge"
            :style="{ color: badgeColor(b) }"
            >{{ b }}</span
          >
        </span>
        <Handle
          :id="`out-${col.name}`"
          type="source"
          :position="Position.Right"
          class="handle"
        />
      </li>
    </ul>
  </div>
</template>

<style scoped>
.erd-table {
  width: 100%;
  background: var(--q-card);
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100% + 40%),
      transparent
    );
  border-radius: var(--q-radius-md);
  box-shadow: var(--q-shadow-sm);
  color: var(--q-card-foreground);
  overflow: hidden;
}

.erd-table.selected {
  border-color: var(--q-primary);
  box-shadow: 0 0 0 1px var(--q-primary);
}

.head {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 10px;
  /* background comes from headStyle — the palette slot @ 0.10. */
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  font-weight: 600;
  font-size: 13px;
}

.head-ico {
  /* colour comes from the headerColor binding. */
  flex: 0 0 auto;
}

.name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.count {
  font-size: 10px;
  font-weight: 400;
  color: var(--q-muted-foreground);
}

/* 22px rows; the 6px slack ErdLayout.cardHeight leaves goes to padding. */
.cols {
  list-style: none;
  margin: 0;
  padding: 3px 0;
}

.col {
  position: relative;
  display: grid;
  grid-template-columns: 26px 1fr auto;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  min-height: 22px;
  font-size: 12px;
}

.markers {
  display: flex;
  gap: 4px;
  width: 26px;
}

.cname {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cname.pk {
  font-weight: 600;
}

.ctype {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-family: var(--q-font-mono);
  font-size: 10px;
  color: var(--q-muted-foreground);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
}

.badge {
  font-size: 9px;
  font-weight: 700;
}

.handle {
  width: 6px !important;
  height: 6px !important;
  background: var(--q-primary) !important;
  border: 1px solid var(--q-card) !important;
  opacity: 0.55;
}
</style>