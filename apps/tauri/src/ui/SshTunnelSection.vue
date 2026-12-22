<script setup lang="ts">
import { computed, ref } from "vue";
import { open as pickFile } from "@tauri-apps/plugin-dialog";
import {
  emptySshJumpHost,
  sshFormIsValid,
  sshTunnelTest,
  type SshTunnelForm,
} from "../api/sshTunnel";
import { formatConnectionError } from "../api/connection";
import QueryaButton from "./QueryaButton.vue";
import QueryaButtonGroup from "./QueryaButtonGroup.vue";

const form = defineModel<SshTunnelForm>({ required: true });

/** Segment order of the auth-method control; index → `SshAuthType`. */
const AUTH_TABS = ["password", "privateKey", "agent"] as const;

function onAuthTabClick(index: number) {
  form.value.authType = AUTH_TABS[index] ?? form.value.authType;
}

/* #2102: the ProxyJump chain — rows of hop credentials dialled before the
 * bastion. Each row carries its own password OR key path (a key path
 * switches the row to key auth); `sshJumpHostIsValid` gates the form. */
function addJumpHost() {
  form.value.jumpHosts.push(emptySshJumpHost());
}

function removeJumpHost(index: number) {
  form.value.jumpHosts.splice(index, 1);
}

const props = defineProps<{
  /** Target DB host as typed in the connection form. */
  targetHost: string;
  targetPort: number | string;
}>();

const testing = ref(false);
const testMessage = ref<string | null>(null);
const testOk = ref(false);

const canTest = computed(() => {
  if (!form.value.enabled) return false;
  const remotePort = Number(props.targetPort);
  return (
    sshFormIsValid(form.value) &&
    props.targetHost.trim().length > 0 &&
    Number.isFinite(remotePort) &&
    remotePort > 0
  );
});

async function pickKey() {
  try {
    const selected = await pickFile({
      multiple: false,
      directory: false,
      title: "SSH private key",
    });
    if (!selected || Array.isArray(selected)) return;
    form.value.privateKeyPath = selected;
  } catch {
    /* cancelled */
  }
}

async function onTest() {
  testMessage.value = null;
  testOk.value = false;
  if (!canTest.value) {
    testMessage.value = "Fill bastion and target host/port first.";
    return;
  }
  testing.value = true;
  try {
    const info = await sshTunnelTest(
      form.value,
      props.targetHost.trim(),
      Number(props.targetPort),
    );
    testOk.value = true;
    testMessage.value = `Tunnel OK · local ${info.localHost}:${info.localPort}`;
  } catch (err) {
    testOk.value = false;
    testMessage.value = formatConnectionError(err);
  } finally {
    testing.value = false;
  }
}
</script>

<template>
  <section class="ssh" data-testid="ssh-tunnel-section">
    <label class="toggle">
      <input v-model="form.enabled" type="checkbox" />
      <span>Connect via SSH bastion</span>
    </label>

    <template v-if="form.enabled">
      <div class="row2">
        <label class="field grow">
          <span>Bastion host</span>
          <input
            v-model="form.host"
            type="text"
            spellcheck="false"
            placeholder="bastion.example.com"
            autocomplete="off"
          />
        </label>
        <label class="field port">
          <span>Port</span>
          <input v-model.number="form.port" type="number" min="1" max="65535" />
        </label>
      </div>

      <label class="field">
        <span>SSH user</span>
        <input
          v-model="form.username"
          type="text"
          spellcheck="false"
          autocomplete="username"
        />
      </label>

      <QueryaButtonGroup
        aria-label="SSH auth method"
        size="sm"
        :items="[
          {
            label: 'Password',
            active: form.authType === 'password',
          },
          {
            label: 'Private key',
            active: form.authType === 'privateKey',
          },
          {
            label: 'Agent',
            active: form.authType === 'agent',
          },
        ]"
        @click="onAuthTabClick"
      />

      <label v-if="form.authType === 'password'" class="field">
        <span>SSH password</span>
        <input
          v-model="form.password"
          type="password"
          autocomplete="current-password"
        />
      </label>

      <template v-else-if="form.authType === 'privateKey'">
        <label class="field">
          <span>Private key path</span>
          <div class="key-row">
            <input
              v-model="form.privateKeyPath"
              type="text"
              spellcheck="false"
              placeholder="~/.ssh/id_ed25519"
            />
            <QueryaButton variant="secondary" size="sm" @click="pickKey">
              Browse…
            </QueryaButton>
          </div>
        </label>
        <label class="field">
          <span>Key passphrase (optional)</span>
          <input
            v-model="form.passphrase"
            type="password"
            autocomplete="off"
          />
        </label>
      </template>

      <div v-else class="agent-note" data-testid="ssh-agent-note">
        Authenticates through the local SSH agent ($SSH_AUTH_SOCK; Pageant
        or the OpenSSH pipe on Windows). The private keys never leave the
        agent.
      </div>

      <div class="jumps" data-testid="ssh-jump-hosts">
        <div class="jumps-head">
          <span>Jump hosts (optional)</span>
          <QueryaButton
            variant="secondary"
            size="sm"
            data-testid="ssh-add-jump"
            @click="addJumpHost"
          >
            Add jump host
          </QueryaButton>
        </div>
        <div
          v-for="(hop, i) in form.jumpHosts"
          :key="i"
          class="jump-row"
          data-testid="ssh-jump-row"
        >
          <div class="jump-row-head">
            <span>Jump {{ i + 1 }}</span>
            <QueryaButton
              variant="secondary"
              size="sm"
              data-testid="ssh-remove-jump"
              @click="removeJumpHost(i)"
            >
              Remove
            </QueryaButton>
          </div>
          <div class="row2">
            <label class="field grow">
              <span>Jump host</span>
              <input
                v-model="hop.host"
                type="text"
                spellcheck="false"
                placeholder="jump.example.com"
                autocomplete="off"
              />
            </label>
            <label class="field port">
              <span>Port</span>
              <input
                v-model.number="hop.port"
                type="number"
                min="1"
                max="65535"
              />
            </label>
          </div>
          <label class="field">
            <span>SSH user</span>
            <input
              v-model="hop.username"
              type="text"
              spellcheck="false"
              autocomplete="off"
            />
          </label>
          <label class="field">
            <span>SSH password</span>
            <input
              v-model="hop.password"
              type="password"
              autocomplete="off"
            />
          </label>
          <label class="field">
            <span>Private key path (switches the row to key auth)</span>
            <input
              v-model="hop.privateKeyPath"
              type="text"
              spellcheck="false"
              placeholder="~/.ssh/id_ed25519"
              autocomplete="off"
            />
          </label>
          <label class="field">
            <span>Key passphrase (optional)</span>
            <input
              v-model="hop.passphrase"
              type="password"
              autocomplete="off"
            />
          </label>
        </div>
      </div>

      <div class="test-row">
        <QueryaButton
          variant="secondary"
          size="sm"
          :disabled="!canTest || testing"
          :loading="testing"
          @click="onTest"
        >
          Test tunnel
        </QueryaButton>
        <p
          v-if="testMessage"
          class="test-msg"
          :class="{ ok: testOk, err: !testOk }"
          data-testid="ssh-test-message"
        >
          {{ testMessage }}
        </p>
      </div>
    </template>
  </section>
</template>

<style scoped>
.ssh {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: var(--q-space-1);
  padding-top: 10px;
  border-top: 1px solid var(--q-border-strong);
}

.toggle {
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
  font-size: 12px;
  color: var(--q-foreground);
  cursor: pointer;
}

.toggle input {
  margin: 0;
}

.field {
  display: flex;
  flex-direction: column;
  gap: var(--q-space-1);
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.field input {
  height: var(--q-control-h-md);
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-strong);
  background: var(--q-surface);
  color: var(--q-foreground);
  padding: 0 var(--q-space-2);
  font: inherit;
  font-size: 13px;
}

.row2 {
  display: flex;
  gap: 10px;
}

.grow {
  flex: 1;
  min-width: 0;
}

.port {
  width: 88px;
  flex: none;
}


.key-row {
  display: flex;
  gap: var(--q-space-2);
  align-items: center;
}

.key-row input {
  flex: 1;
  min-width: 0;
}

.agent-note {
  font-size: 11px;
  color: var(--q-muted-foreground);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-control);
  padding: var(--q-space-2) 10px;
}

.jumps {
  display: flex;
  flex-direction: column;
  gap: var(--q-space-2);
}

.jumps-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--q-space-2);
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.jump-row {
  display: flex;
  flex-direction: column;
  gap: var(--q-space-2);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-control);
  padding: var(--q-space-2);
}

.jump-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--q-space-2);
  font-size: 11px;
  font-weight: 600;
  color: var(--q-foreground);
}

.test-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.test-msg {
  margin: 0;
  font-size: 11px;
  flex: 1;
  min-width: 140px;
}

.test-msg.ok {
  color: var(--q-success);
}

.test-msg.err {
  color: var(--q-destructive);
}
</style>
