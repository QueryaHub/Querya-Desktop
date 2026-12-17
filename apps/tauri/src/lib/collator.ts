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