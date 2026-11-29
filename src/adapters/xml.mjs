/**
 * A minimal, strict XML reader for the manifests the adapters read (Maven's `pom.xml`, MSBuild
 * project files, `.slnx` solutions). Well-formed XML only: no DOCTYPE, so no entity it would
 * define, and only the five standard entities and character references. Pure, with no
 * dependency.
 */

const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const XML_NAME = /[A-Za-z_][\w.:-]*/y;
const XML_ATTRIBUTE = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const XML_TAG_END = /\s*(\/?)>/y;
const MAX_XML_DEPTH = 200;

/** Whether a character reference names a character XML allows (the Char production). */
const isXmlChar = (code) =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff);

/** Text with its entity and character references decoded, or null for one XML doesn't define. */
function decodeXml(text) {
  let bad = false;
  const out = text.replace(/&([^;\s&<]*)(;?)/g, (all, body, semi) => {
    if (semi === ";" && Object.hasOwn(ENTITIES, body)) {
      return ENTITIES[body];
    }
    const code = /^#[0-9]{1,7}$/.test(body)
      ? parseInt(body.slice(1), 10)
      : /^#x[0-9A-Fa-f]{1,6}$/.test(body)
        ? parseInt(body.slice(2), 16)
        : NaN;
    if (semi === ";" && isXmlChar(code)) {
      return String.fromCodePoint(code);
    }
    bad = true;
    return "";
  });
  return bad ? null : out;
}

/**
 * A well-formed XML document as `{ root }`, its root element `{ name, attributes, children, text }`
 * (`name` without a namespace prefix, `attributes` by their full name, `text` the element's own
 * character data), or `{ error }`. A DOCTYPE
 * (and so any entity it would define), an unknown entity, an unclosed construct or a mismatched
 * tag is an error.
 */
export function readXml(text) {
  const top = { qname: null, children: [], text: "" };
  const stack = [top];
  const fail = (error) => ({ error });
  let at = text.startsWith("﻿") ? 1 : 0;
  while (at < text.length) {
    const lt = text.indexOf("<", at);
    const chunk = text.slice(at, lt === -1 ? text.length : lt);
    if (chunk.trim() !== "") {
      if (stack.length === 1) {
        return fail("text outside the root element");
      }
      const decoded = decodeXml(chunk);
      if (decoded === null) {
        return fail("an entity reference XML doesn't define");
      }
      stack.at(-1).text += decoded;
    }
    if (lt === -1) {
      break;
    }
    const closed = (close, what) => {
      const end = text.indexOf(close, lt + 2);
      return end === -1 ? fail(`${what} that isn't closed`) : { end };
    };
    let next;
    if (text.startsWith("<?", lt)) {
      const got = closed("?>", "a processing instruction");
      next = got.error ? got : got.end + 2;
    } else if (text.startsWith("<!--", lt)) {
      const got = closed("-->", "a comment");
      next = got.error ? got : got.end + 3;
    } else if (text.startsWith("<![CDATA[", lt)) {
      const got = closed("]]>", "a CDATA section");
      if (!got.error && stack.length === 1) {
        return fail("text outside the root element");
      }
      if (!got.error) {
        stack.at(-1).text += text.slice(lt + 9, got.end);
      }
      next = got.error ? got : got.end + 3;
    } else if (text.startsWith("<!", lt)) {
      return fail("a DOCTYPE or another declaration");
    } else if (text.startsWith("</", lt)) {
      XML_NAME.lastIndex = lt + 2;
      const name = XML_NAME.exec(text)?.[0];
      const end = text.indexOf(">", lt);
      if (!name || end === -1 || text.slice(lt + 2 + name.length, end).trim() !== "") {
        return fail("a closing tag ci-kit can't read");
      }
      if (stack.length === 1 || stack.at(-1).qname !== name) {
        return fail(`</${name}> doesn't close the open element`);
      }
      stack.pop();
      next = end + 1;
    } else {
      XML_NAME.lastIndex = lt + 1;
      const name = XML_NAME.exec(text)?.[0];
      if (!name) {
        return fail("a tag ci-kit can't read");
      }
      let i = lt + 1 + name.length;
      const attributes = Object.create(null);
      for (let match; (XML_ATTRIBUTE.lastIndex = i), (match = XML_ATTRIBUTE.exec(text)); i = XML_ATTRIBUTE.lastIndex) {
        const value = decodeXml(match[2] ?? match[3]);
        if (value === null || Object.hasOwn(attributes, match[1])) {
          return fail(value === null ? "an entity reference XML doesn't define" : `a repeated ${match[1]} attribute`);
        }
        attributes[match[1]] = value;
      }
      XML_TAG_END.lastIndex = i;
      const tail = XML_TAG_END.exec(text);
      if (!tail) {
        return fail(`a <${name}> tag ci-kit can't read`);
      }
      if (stack.length === 1 && top.children.length > 0) {
        return fail("more than one root element");
      }
      if (stack.length > MAX_XML_DEPTH) {
        return fail("elements nested too deep");
      }
      const element = { name: name.slice(name.indexOf(":") + 1), qname: name, attributes, children: [], text: "" };
      stack.at(-1).children.push(element);
      if (tail[1] !== "/") {
        stack.push(element);
      }
      next = XML_TAG_END.lastIndex;
    }
    if (typeof next !== "number") {
      return next;
    }
    at = next;
  }
  if (stack.length !== 1) {
    return fail(`the <${stack.at(-1).qname}> element isn't closed`);
  }
  return top.children.length === 1 ? { root: top.children[0] } : fail("no root element");
}

/** `element`'s first child named `name`, or undefined when it has none (or `element` is undefined). */
export const child = (element, name) => element?.children.find((item) => item.name === name);

/** `element`'s children named `name`, in order: [] when it has none (or `element` is undefined). */
export const childrenOf = (element, name) => element?.children.filter((item) => item.name === name) ?? [];

/**
 * Every element below `element` whose name is in the set `names`, in document order, appended to
 * `out` (which it returns): [] when there is none.
 */
export function descendants(element, names, out = []) {
  for (const item of element.children) {
    if (names.has(item.name)) {
      out.push(item);
    }
    descendants(item, names, out);
  }
  return out;
}
/** `element`'s own character data, trimmed, or null when `element` is undefined (a missing child). */
export const textOf = (element) => (element === undefined ? null : element.text.trim());
