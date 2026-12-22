import { Type } from "typebox";

/** A string enum as `{ type: "string", enum }`, which every model provider accepts, unlike TypeBox's `anyOf` of literals. */
export function StringEnum<const T extends readonly string[]>(values: T, options: { description?: string } = {}) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}
