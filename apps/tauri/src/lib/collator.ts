/**
 * #2729/i18n — the one collator for user-visible lists. Code-unit `<`
 * sorts (UTF-16 order) disagree across views and break on CJK/accented
 * names; the shared base-sensitivity collator is the house order. Engine
 * parity that genuinely needs code units (a driver's own permutation)
 * keeps a literal comparator with the parity documented at the site.
 */
export const userCollator = new Intl.Collator(undefined, {
  sensitivity: "base",
});

/** #2778 — the total-order comparator for user-visible sorts: the shared
 * collator first, then a code-unit tie-break for collator-equal names
 * (base sensitivity makes "cafe" === "café"). Without the fallback a
 * stable sort leaves input order — or the engine's scan order — leaking
 * into the list (#5997410f added this lane to redisKeyTree alone). */
export function userTotalOrder(a: string, b: string): number {
  return userCollator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}