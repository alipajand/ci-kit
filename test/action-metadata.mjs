/**
 * A reader for the shape of ci-kit's action metadata files: top-level keys, `inputs` and
 * `outputs` maps with scalar properties, and, for a composite action, its steps. Not a YAML
 * parser: it reads the subset these files use and throws on anything it doesn't expect.
 */

const unquote = (value) => {
  const text = value.trim();
  if (/^".*"$/.test(text) || /^'.*'$/.test(text)) return text.slice(1, -1);
  return text;
};

/** The block of lines under a top-level `key:`, up to the next top-level key. */
function block(lines, key) {
  const start = lines.findIndex((line) => line === `${key}:`);
  if (start === -1) return [];
  const end = lines.findIndex((line, i) => i > start && /^\S/.test(line));
  return lines.slice(start + 1, end === -1 ? lines.length : end);
}

/** `inputs:` or `outputs:` as { name: { property: value } }. Folded values (`>-`) read as "". */
function entries(lines, key) {
  const result = {};
  let current = null;
  for (const line of block(lines, key)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    let match = /^ {2}([a-z][a-z0-9-]*):$/.exec(line);
    if (match) {
      current = result[match[1]] = {};
      continue;
    }
    match = /^ {4}([a-z]+):(.*)$/.exec(line);
    if (match && current) {
      current[match[1]] = match[2].trim() === ">-" ? "" : unquote(match[2]);
      continue;
    }
    if (/^ {6}/.test(line) && current) continue; // a folded description's text
    throw new Error(`unexpected line under ${key}: ${line}`);
  }
  return result;
}

/** The composite steps as [{ name, id, if, uses, with: {}, ... }]. */
function steps(lines) {
  const runs = block(lines, "runs");
  const start = runs.findIndex((line) => line === "  steps:");
  const result = [];
  let current = null;
  let inWith = false;
  for (const line of start === -1 ? [] : runs.slice(start + 1)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    let match = /^ {4}- ([a-z-]+):(.*)$/.exec(line);
    if (match) {
      current = { with: {} };
      result.push(current);
      current[match[1]] = unquote(match[2]);
      inWith = false;
      continue;
    }
    match = /^ {6}([a-z-]+):(.*)$/.exec(line);
    if (match && current) {
      inWith = match[1] === "with";
      if (!inWith) current[match[1]] = unquote(match[2]);
      continue;
    }
    match = /^ {8}([a-z-]+):(.*)$/.exec(line);
    if (match && current && inWith) {
      current.with[match[1]] = unquote(match[2]);
      continue;
    }
    if (/^ {8}/.test(line) && current) continue; // a run script or env block
    throw new Error(`unexpected line under runs.steps: ${line}`);
  }
  return result;
}

export function readActionMetadata(text) {
  const lines = text.split("\n");
  const top = {};
  for (const line of lines) {
    const match = /^([a-z]+):(.*)$/.exec(line);
    if (match) top[match[1]] = unquote(match[2]);
  }
  return {
    name: top.name,
    branding: Object.fromEntries(
      block(lines, "branding").map((line) => {
        const [key, ...rest] = line.trim().split(":");
        return [key, unquote(rest.join(":"))];
      })
    ),
    inputs: entries(lines, "inputs"),
    outputs: entries(lines, "outputs"),
    using: (block(lines, "runs").find((line) => /^ {2}using:/.test(line)) ?? "").split(":")[1]?.trim(),
    steps: steps(lines),
  };
}
