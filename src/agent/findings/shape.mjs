/** Shape checks the findings importers share, apart from index.mjs so no module cycle forms. */

export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Whether `value` is an object with exactly the `required` keys and, of `optional`, nothing else:
 * how an importer recognizes a tool's output that carries no version of its own.
 */
export function shapeIs(value, required, optional = []) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  return (
    required.every((key) => keys.includes(key)) && keys.every((key) => required.includes(key) || optional.includes(key))
  );
}
