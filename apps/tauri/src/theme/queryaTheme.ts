export type QueryaThemeMode = "system" | "light" | "dark";

const STORAGE_KEY = "querya.theme";

export function readStoredTheme(): QueryaThemeMode {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  // Flutter QueryaTheme.darkDefault — first launch is dark, not OS light.
  return "dark";
}

export function applyTheme(mode: QueryaThemeMode): void {
  const root = document.documentElement;
  if (mode === "system") {
    root.removeAttribute("data-theme");
  } else {
    root.setAttribute("data-theme", mode);
  }
  localStorage.setItem(STORAGE_KEY, mode);
}

/**
 * Theme cross-fade gate — QueryaThemeMotion.duration (querya_theme_motion.dart:13-30):
 * instant unless the preference is on and the motion level isn't off;
 * Reduced halves the 320ms slow token. The visual half of the pair is the
 * `.q-theme-anim` rule in base.css (#2072).
 */
export function themeFadeDuration(
  level: "off" | "reduced" | "full",
  preferenceEnabled: boolean,
): number {
  if (!preferenceEnabled || level === "off") return 0;
  return level === "reduced" ? 160 : 320;
}

/** Run `mutate` inside the cross-fade window (a no-op class swap when the
 * fade is disabled). */
export function withThemeFade(
  durMs: number,
  mutate: () => void,
): void {
  const root = document.documentElement;
  if (durMs <= 0) {
    mutate();
    return;
  }
  root.classList.add("q-theme-anim");
  root.style.setProperty("--q-theme-dur", `${durMs}ms`);
  mutate();
  window.setTimeout(() => {
    root.classList.remove("q-theme-anim");
    root.style.removeProperty("--q-theme-dur");
  }, durMs + 60);
}

export function initTheme(): QueryaThemeMode {
  const mode = readStoredTheme();
  applyTheme(mode);
  return mode;
}
