/**
 * `copyWith` for the plain-object theme models — the TS shape of Dart's
 * `x.copyWith(field: value ?? this.field)`: keys present with `undefined` are
 * ignored (the field keeps its base value), keys present with `null` are
 * applied (nullable fields like `widgetBorder`). (#2383)
 */
export function copyWithModel<T extends object>(base: T, patch: Partial<T>): T {
  const out = {} as Record<string, unknown>;
  Object.assign(out, base);
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}