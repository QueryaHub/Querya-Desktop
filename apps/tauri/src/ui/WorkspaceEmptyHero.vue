<script setup lang="ts">
import { computed } from "vue";
import { useConnectionsStore } from "../stores/connections";
import QueryaButton from "./QueryaButton.vue";

const emit = defineEmits<{
  newConnection: [];
  /// #2101: the from-URL dialog (Flutter `empty_new_from_url`).
  newConnectionFromUrl: [];
  openSqlite: [];
  launchDemo: [];
  openTour: [];
  openRecent: [id: string];
}>();

const connections = useConnectionsStore();

/* C81: "Recent" meant recency — order by the store's last-used map
   (name order only as the tie-break), not by the saved list order. */
const recents = computed(() =>
  [...connections.items]
    .sort((a, b) => {
      const da = connections.lastUsedAt.get(a.id) ?? 0;
      const db = connections.lastUsedAt.get(b.id) ?? 0;
      if (db !== da) return db - da;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 5),
);
</script>

<template>
  <div class="hero" data-testid="workspace-empty-hero">
    <h1 class="brand">Querya</h1>
    <p class="lead">Connect to a database to start exploring.</p>
    <div class="actions">
      <QueryaButton
        variant="primary"
        size="lg"
        data-testid="hero-new-connection"
        @click="emit('newConnection')"
      >
        New connection
      </QueryaButton>
      <QueryaButton
        variant="secondary"
        size="lg"
        data-testid="hero-new-from-url"
        @click="emit('newConnectionFromUrl')"
      >
        New from URL
      </QueryaButton>
      <QueryaButton
        variant="secondary"
        size="lg"
        data-testid="hero-open-sqlite"
        @click="emit('openSqlite')"
      >
        Open SQLite file…
      </QueryaButton>
      <QueryaButton
        variant="secondary"
        size="lg"
        data-testid="hero-demo"
        @click="emit('launchDemo')"
      >
        Demo
      </QueryaButton>
      <QueryaButton
        variant="ghost"
        size="lg"
        data-testid="hero-tour"
        @click="emit('openTour')"
      >
        Welcome tour
      </QueryaButton>
    </div>

    <section
      v-if="recents.length"
      class="recents q-glass-card"
      data-testid="hero-recents"
    >
      <h2>Recent</h2>
      <ul>
        <li v-for="c in recents" :key="c.id">
          <button type="button" class="recent" @click="emit('openRecent', c.id)">
            <span class="r-name">{{ c.name }}</span>
            <span class="r-meta">
              {{ c.driver }}<template v-if="c.mock"> · demo</template>
            </span>
          </button>
        </li>
      </ul>
    </section>

    <p class="hint">
      <kbd>Ctrl</kbd>+<kbd>P</kbd> command palette ·
      <kbd>Ctrl</kbd>+<kbd>K</kbd> go to object ·
      <kbd>Ctrl</kbd>+<kbd>,</kbd> preferences
    </p>
  </div>
</template>

<style scoped>
.hero {
  height: 100%;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: var(--q-space-3);
  padding: var(--q-space-8);
  text-align: center;
  background: var(--q-canvas);
}

.brand {
  margin: 0;
  font-size: var(--q-text-hero);
  font-weight: var(--q-weight-title);
  letter-spacing: -0.04em;
  color: var(--q-foreground);
}

.lead {
  margin: 0;
  max-width: 28rem;
  color: var(--q-muted-foreground);
  font-size: var(--q-text-sm);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: var(--q-space-4);
}

.recents {
  margin-top: var(--q-space-5);
  width: min(22rem, 100%);
  text-align: start;
  /* Glass empty-state card (#2612 wave 2a): material rides
     `.q-glass-card`; the card keeps its own padding/radius/border. */
  padding: 12px 14px;
  border-radius: var(--q-radius-surface);
  border: 1px solid var(--q-glass-border);
}

.recents h2 {
  margin: 0 0 8px;
  font-size: 11px;
  font-weight: var(--q-weight-bold);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.recents ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.recent {
  appearance: none;
  width: 100%;
  border: 0;
  background: transparent;
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--q-radius-control);
  cursor: pointer;
  color: var(--q-foreground);
  font: inherit;
  font-size: 13px;
  text-align: start;
}

.recent:hover {
  background: var(--q-accent);
}

.r-name {
  font-weight: var(--q-weight-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.r-meta {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-family: var(--q-font-mono);
}

.hint {
  margin: var(--q-space-4) 0 0;
  max-width: 36rem;
  font-size: 12px;
  color: var(--q-muted-foreground);
  line-height: 1.45;
}

kbd {
  font-family: var(--q-font-mono);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: var(--q-radius-sm);
  border: 1px solid var(--q-border);
  background: var(--q-surface);
}
</style>
