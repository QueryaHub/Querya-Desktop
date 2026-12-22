/**
 * #2729/i18n — the strings map BEFORE the library.
 *
 * Every user-facing string a locale #2 would translate rides here keyed
 * by id; components import the entry instead of inlining the copy. ICU
 * plurals are the entry shape from day one ({ one, other }) so vue-i18n +
 * `PluralRules` wire straight in when locale #2 lands — #2623's
 * pluralization-re-invented class dies here instead of recurring per call
 * site. The extraction is targeted (the count/plural class + the copy this
 * wave touched); the rest of the 80-file sweep follows as strings are
 * touched — translation itself stays a rewrite, not a sweep.
 */

/** One pluralized noun — ICU `select` shape (`one` / `other`; a future
 * locale adds `few`/`many`/`zero` without moving the call sites). */
export type PluralEntry = { one: string; other: string };

export const str = {
  change: { one: "change", other: "changes" },
  statement: { one: "statement", other: "statements" },
  row: { one: "row", other: "rows" },
  column: { one: "col", other: "cols" },
  document: { one: "document", other: "documents" },
  key: { one: "key", other: "keys" },
  index: { one: "index", other: "indexes" },
  page: { one: "page", other: "pages" },
} as const satisfies Record<string, PluralEntry>;

/** The ICU plural slot for n — `one` for exactly 1 in the common locales
 * (the English class); every other rule rides `other` until a locale with
 * few/many pairs arrives. */
const pluralRules = new Intl.PluralRules(undefined);

export function plural(entry: PluralEntry, n: number): string {
  return pluralRules.select(n) === "one" ? entry.one : entry.other;
}