export type QueryaThemeMode = "system" | "light" | "dark";

const STORAGE_KEY = "querya.theme";
const PALETTE_KEY = "querya.palette";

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
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Read-only storage (private mode / quota): the attr applies, the
    // mode just doesn't persist — the next launch falls back to dark.
  }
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

/**
 * Repaint signal for canvas consumers (#2385). The MutationObserver in
 * `subscribeThemeChanges` watches `data-theme` only, so a palette override
 * under the SAME mode (dark→dark) never repaints Glide/ECharts. Setting
 * `data-palette` (the active palette's id — hash or slug) gives those
 * consumers a second attribute to key on. `null`/`""` clears the attribute.
 */
export function applyPalette(id: string | null): void {
  const root = document.documentElement;
  try {
    if (id == null || id === "") {
      root.removeAttribute("data-palette");
      localStorage.removeItem(PALETTE_KEY);
    } else {
      root.setAttribute("data-palette", id);
      localStorage.setItem(PALETTE_KEY, id);
    }
  } catch {
    // Read-only storage: the attribute still applies — the repaint signal
    // is the point, only the persistence degrades.
  }
}

export function readStoredPalette(): string | null {
  return localStorage.getItem(PALETTE_KEY);
}

export function initTheme(): QueryaThemeMode {
  const mode = readStoredTheme();
  applyTheme(mode);
  const palette = readStoredPalette();
  if (palette != null) applyPalette(palette);
  return mode;
}
