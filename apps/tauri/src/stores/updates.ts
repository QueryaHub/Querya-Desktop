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

  /** #2463: overlapping checks share one in-flight promise — a dedupe
   * branch that returned early left `lastCheck === null`, and callers
   * reading it (status bar, onCheckUpdates) reported a false failure. */
  let inflight: Promise<UpdateCheck> | null = null;

  /** Runs a check with the stored channel; `fallbackVersion` labels "up to date". */
  function runCheck(fallbackVersion = ""): Promise<UpdateCheck> {
    if (inflight) return inflight;
    const preferences = usePreferencesStore();
    checking.value = true;
    inflight = checkForUpdates(
      preferences.state.updateChannel,
      fallbackVersion,
    )
      .then((check) => {
        lastCheck.value = check;
        return check;
      })
      .finally(() => {
        checking.value = false;
        inflight = null;
      });
    return inflight;
  }

  return { checking, lastCheck, runCheck };
});