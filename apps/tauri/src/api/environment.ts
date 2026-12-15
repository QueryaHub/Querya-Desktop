//! #2105: the environment tag vocabulary — the Flutter
//! `ConnectionEnvironment` enum parity (core/security/connection_environment.dart).
//! The persisted tag drives the DEV/STAGING/PROD badge and the title /
//! status-bar chrome tints.

export type ConnectionEnvironment = "development" | "staging" | "production";

/** The three tags in form order — the Flutter `ConnectionEnvironment.values`
 * parity: `label` for forms/menus, `badge` for the pill. */
export const ENVIRONMENT_OPTIONS: ReadonlyArray<{
  value: ConnectionEnvironment;
  label: string;
  badge: string;
}> = [
  { value: "development", label: "Development", badge: "DEV" },
  { value: "staging", label: "Staging", badge: "STAGING" },
  { value: "production", label: "Production", badge: "PROD" },
];

/** Narrow a persisted tag — an unknown or blank value reads as untagged
 * (the Flutter `ConnectionEnvironment.fromStorageValue` null parity). */
export function asEnvironment(value: unknown): ConnectionEnvironment | null {
  return ENVIRONMENT_OPTIONS.some((option) => option.value === value)
    ? (value as ConnectionEnvironment)
    : null;
}

/** The chrome tint for an environment — the Flutter `environmentChromeColor`
 * parity (connection_environment_badge.dart:28-48): production blends its
 * accent @0.2 into the base, staging @0.1, development and untagged keep
 * the base untouched. Returns the `color-mix()` CSS, or null when the
 * chrome stays as-is. */
export function environmentChromeTint(
  value: unknown,
  base: string,
): string | null {
  switch (asEnvironment(value)) {
    case "production":
      return `color-mix(in srgb, var(--q-destructive) 20%, ${base})`;
    case "staging":
      return `color-mix(in srgb, var(--q-warning) 10%, ${base})`;
    default:
      return null;
  }
}