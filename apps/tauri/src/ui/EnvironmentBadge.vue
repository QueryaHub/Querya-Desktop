<script setup lang="ts">
/** #2105: the environment pill — the Flutter `ConnectionEnvironmentBadge`
 * parity (shared/widgets/connection_environment_badge.dart): an accent
 * DEV/STAGING/PROD tag on a 16% tint fill with a 55% accent border; the
 * compact variant shrinks the padding + text for the status bar. */
import { computed } from "vue";
import { asEnvironment, ENVIRONMENT_OPTIONS } from "../api/environment";

const props = withDefaults(
  defineProps<{
    environment: string | null | undefined;
    /** Smaller padding and text — the status-bar variant (Flutter
     * `compact`). */
    compact?: boolean;
  }>(),
  { compact: false },
);

/** Unknown or blank tags read as untagged — nothing renders, like the
 * Flutter `fromStorageValue` null parity. */
const option = computed(() => {
  const tag = asEnvironment(props.environment);
  return tag == null
    ? null
    : (ENVIRONMENT_OPTIONS.find((o) => o.value === tag) ?? null);
});
</script>

<template>
  <span
    v-if="option"
    class="env-badge"
    :class="[
      `env-badge--${option.value}`,
      { 'env-badge--compact': compact },
    ]"
    data-testid="environment-badge"
    :title="`${option.label} environment`"
  >
    {{ option.badge }}
  </span>
</template>

<style scoped>
/* connection_environment_badge.dart:51-95 — the accent fill @0.16, the
   border @0.55, radius 4, w700 tag with 0.4 letter-spacing; the compact
   variant (status bar) shrinks the padding 7/2 → 5/1 and 10.5px → 9px.
   The accent per tag is the Flutter `environmentAccentColor` parity:
   success / warning / destructive. */
.env-badge {
  display: inline-block;
  padding: 2px 7px;
  border: 1px solid color-mix(in srgb, var(--q-env-accent) 55%, transparent);
  border-radius: var(--q-radius-sm);
  background: color-mix(in srgb, var(--q-env-accent) 16%, transparent);
  color: var(--q-env-accent);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.4px;
  line-height: 1.35;
  white-space: nowrap;
  user-select: none;
}

.env-badge--development {
  --q-env-accent: var(--q-success);
}

.env-badge--staging {
  --q-env-accent: var(--q-warning);
}

.env-badge--production {
  --q-env-accent: var(--q-destructive);
}

.env-badge--compact {
  padding: 1px 5px;
  font-size: 9px;
}
</style>