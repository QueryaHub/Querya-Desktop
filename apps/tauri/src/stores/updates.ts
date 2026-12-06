import { defineStore } from "pinia";
import { ref } from "vue";
import { checkForUpdates, type UpdateCheck } from "../api/updates";
import { usePreferencesStore } from "./preferences";

/**
 * Shared update-check state.
 *
 * The startup check (gated by the `checkUpdatesOnStartup` preference) and the
 * About dialog both go through here, so they show one consistent result and
 * the channel comes from `updateChannel` instead of a hardcoded default.
 */
export const useUpdatesStore = defineStore("updates", () => {
  const checking = ref(false);
  const lastCheck = ref<UpdateCheck | null>(null);

  /** Runs a check with the stored channel; `fallbackVersion` labels "up to date". */
  async function runCheck(fallbackVersion = "") {
    if (checking.value) return;
    const preferences = usePreferencesStore();
    checking.value = true;
    try {
      lastCheck.value = await checkForUpdates(
        preferences.state.updateChannel,
        fallbackVersion,
      );
    } finally {
      checking.value = false;
    }
  }

  return { checking, lastCheck, runCheck };
});