<script setup lang="ts">
/**
 * #2101: the Test Connection feedback line — the success text (with the
 * round-trip latency) or the driver's error, under the form's last field
 * (the SshTunnelSection test-msg pattern). `null` renders nothing.
 */
defineProps<{ result: { ok: boolean; message: string } | null }>();
</script>

<template>
  <p
    v-if="result"
    class="test-msg"
    :class="{ ok: result.ok, err: !result.ok }"
    data-testid="ncd-test-message"
    role="status"
  >
    {{ result.message }}
  </p>
</template>

<style scoped>
.test-msg {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.4;
}

.test-msg.ok {
  color: var(--q-success, #3d9a6a);
}

.test-msg.err {
  color: var(--q-destructive, #e35d6a);
}
</style>