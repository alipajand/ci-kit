/**
 * A small JSON Schema (2020-12) checker for ci-kit's own schemas, so neither `ci-kit validate`
 * nor the tests need a schema library. It knows only the keywords below and throws on any other, so a schema can't grow a
 * keyword these tests would silently skip. It asserts `contentSchema` (the standard makes it an
 * annotation): an output that holds JSON text is parsed and checked.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SCHEMA_DIR = join(import.meta.dirname, "../schema");

const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "title", "description", "default", "examples"]);
const ASSERTIONS = new Set([
  "$ref",
  "$defs",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
  "minProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "pattern",
  "anyOf",
  "contentMediaType",
  "contentSchema",
]);

const cache = new Map();

/** A schema file from schema/, parsed once. */
export function loadSchema(name) {
  if (!cache.has(name)) {
    cache.set(name, JSON.parse(readFileSync(join(SCHEMA_DIR, name), "utf8")));
  }
  return cache.get(name);
}

/** Every subschema of `schema`, with its JSON pointer: the positions this checker reads. */
export function* subschemas(schema, pointer = "") {
  if (typeof schema === "boolean") {
    return;
  }
  yield [pointer, schema];
  for (const key of ["properties", "$defs"]) {
    for (const [name, child] of Object.entries(schema[key] ?? {})) {
      yield* subschemas(child, `${pointer}/${key}/${name}`);
    }
  }
  for (const key of ["additionalProperties", "propertyNames", "items", "contentSchema"]) {
    if (schema[key] !== undefined) {
      yield* subschemas(schema[key], `${pointer}/${key}`);
    }
  }
  for (const [index, child] of (schema.anyOf ?? []).entries()) {
    yield* subschemas(child, `${pointer}/anyOf/${index}`);
  }
}

/** Keywords in `schema` that this checker doesn't know, as JSON pointers. */
export function unknownKeywords(schema) {
  const unknown = [];
  for (const [pointer, sub] of subschemas(schema)) {
    for (const key of Object.keys(sub)) {
      if (!ANNOTATIONS.has(key) && !ASSERTIONS.has(key)) {
        unknown.push(`${pointer}/${key}`);
      }
    }
  }
  return unknown;
}

const typeOf = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
};

const matchesType = (value, type) => {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
};

/**
 * Whether `a` and `b` are the same JSON value. Types are compared first, so a value of another
 * type is never walked, and the walk goes no deeper than `b` (a schema's `const` or `enum` option).
 */
function isDeepEqual(a, b) {
  const type = typeOf(a);
  if (type !== typeOf(b)) return false;
  if (type === "array") return a.length === b.length && b.every((item, index) => isDeepEqual(a[index], item));
  if (type === "object") {
    const keys = Object.keys(b);
    return (
      Object.keys(a).length === keys.length && keys.every((key) => Object.hasOwn(a, key) && isDeepEqual(a[key], b[key]))
    );
  }
  return a === b;
}

// The errors that say a value has the wrong shape for a schema: the wrong type, or a `const` or
// `enum` of other types. An `anyOf` branch that fails only with one of these doesn't apply.
const shapeErrors = new WeakSet();

function resolve(ref, root) {
  const [file, fragment = ""] = ref.split("#");
  const doc = file ? loadSchema(file) : root;
  let target = doc;
  for (const part of fragment.split("/").filter(Boolean)) {
    target = target?.[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  if (target === undefined) {
    throw new Error(`unresolved $ref ${ref}`);
  }
  return { schema: target, root: doc };
}

/**
 * The errors of `value` against `schema`, each `{ pointer, message }` with the JSON pointer of
 * the failing value. An empty list means valid.
 */
export function validate(value, schema, { root = schema, pointer = "" } = {}) {
  if (schema === true) return [];
  if (schema === false) return [{ pointer, message: "no value is allowed here" }];
  const errors = [];
  const add = (message, at = pointer, shape = false) => {
    const problem = { pointer: at, message };
    if (shape) shapeErrors.add(problem);
    errors.push(problem);
  };
  for (const key of Object.keys(schema)) {
    if (!ANNOTATIONS.has(key) && !ASSERTIONS.has(key)) {
      throw new Error(`unsupported keyword ${key} at ${pointer || "/"}`);
    }
  }
  // One at a time, not spread into a call: a long array's problems would pass V8's argument limit.
  const sub = (child, at, childSchema, childRoot = root) => {
    for (const problem of validate(child, childSchema, { root: childRoot, pointer: at })) errors.push(problem);
  };

  if (schema.$ref !== undefined) {
    const target = resolve(schema.$ref, root);
    sub(value, pointer, target.schema, target.root);
  }
  if (schema.type !== undefined) {
    const types = [schema.type].flat();
    if (!types.some((type) => matchesType(value, type))) {
      add(`must be ${types.join(" or ")}`, pointer, true);
      return errors;
    }
  }
  if (schema.const !== undefined && !isDeepEqual(value, schema.const)) {
    add(`must be ${JSON.stringify(schema.const)}`, pointer, typeOf(value) !== typeOf(schema.const));
  }
  if (schema.enum !== undefined && !schema.enum.some((option) => isDeepEqual(value, option))) {
    const shape = !schema.enum.some((option) => typeOf(option) === typeOf(value));
    add(`must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")}`, pointer, shape);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) {
      add(`must be at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) {
      add(`must be at most ${schema.maxLength} characters`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
      add(`must match ${schema.pattern}`);
    }
    if (schema.contentMediaType === "application/json") {
      let parsed;
      try {
        parsed = JSON.parse(value);
      } catch {
        add("must be JSON text");
        return errors;
      }
      if (schema.contentSchema !== undefined) {
        sub(parsed, pointer, schema.contentSchema);
      }
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) add(`must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) add(`must be at most ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      add(`must have at least ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      add(`must have at most ${schema.maxItems} items`);
    }
    if (schema.items !== undefined) {
      value.forEach((item, index) => sub(item, `${pointer}/${index}`, schema.items));
    }
  }
  if (typeOf(value) === "object") {
    const keys = Object.keys(value);
    const escape = (key) => key.replaceAll("~", "~0").replaceAll("/", "~1");
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) {
        add(`must have ${key}`);
      }
    }
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
      add(`must have at least ${schema.minProperties} keys`);
    }
    for (const key of keys) {
      const at = `${pointer}/${escape(key)}`;
      if (schema.propertyNames !== undefined) {
        sub(key, at, schema.propertyNames);
      }
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        sub(value[key], at, schema.properties[key]);
      } else if (schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) {
          add(`unknown key "${key}"`, at);
        } else {
          sub(value[key], at, schema.additionalProperties);
        }
      }
    }
  }
  if (schema.anyOf !== undefined) {
    const branches = schema.anyOf.map((branch) => validate(value, branch, { root, pointer }));
    if (!branches.some((branchErrors) => branchErrors.length === 0)) {
      // When the value's shape rules out every branch but one, that branch's problems say where
      // the value goes wrong; otherwise no branch is the one the value meant.
      const applicable = branches.filter(
        (branchErrors) => !branchErrors.every((problem) => problem.pointer === pointer && shapeErrors.has(problem))
      );
      if (applicable.length === 1) {
        for (const problem of applicable[0]) errors.push(problem);
      } else {
        add(`must match one of ${schema.anyOf.length} alternatives`, pointer, applicable.length === 0);
      }
    }
  }
  return errors;
}
