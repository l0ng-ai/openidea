/** A document type declaration that describes the elements and attributes of one XML document. */

interface ElementUse {
  count: number;
  /** Something other than elements and white space between them. */
  text: boolean;
  /** Anything at all between the tags: `EMPTY` allows not even a comment. */
  content: boolean;
  /** Per child element name: how many of the elements have it, and whether one has several in a row. */
  children: Map<string, { present: number; repeated: boolean }>;
  /** For each child element name, the names that come right after it. */
  followers: Map<string, Set<string>>;
  /** Children of one name are apart, with others in between. */
  scattered: boolean;
  attributes: Map<string, number>;
}

/** Parses with the web view's XML parser, which also finds undeclared entities; null when not well-formed. */
export function parseXml(source: string): Document | null {
  const doc = new DOMParser().parseFromString(source, "application/xml");
  return doc.getElementsByTagName("parsererror").length ? null : doc;
}

function collect(doc: Document): Map<string, ElementUse> {
  const uses = new Map<string, ElementUse>();
  const visit = (element: Element) => {
    let use = uses.get(element.tagName);
    if (!use) {
      use = {
        count: 0,
        text: false,
        content: false,
        children: new Map(),
        followers: new Map(),
        scattered: false,
        attributes: new Map(),
      };
      uses.set(element.tagName, use);
    }
    use.count++;
    for (const { name } of element.attributes) use.attributes.set(name, (use.attributes.get(name) ?? 0) + 1);

    const seen = new Set<string>();
    let previous: string | null = null;
    // An XHTML `<template>` keeps its children in a fragment of its own.
    const parent = element instanceof HTMLTemplateElement ? element.content : element;
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      use.content = true;
      if (node.nodeType === Node.CDATA_SECTION_NODE) use.text = true;
      else if (node.nodeType === Node.TEXT_NODE) use.text ||= /[^ \t\r\n]/.test(node.nodeValue ?? "");
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const name = (node as Element).tagName;
      const child = use.children.get(name) ?? { present: 0, repeated: false };
      use.children.set(name, child);
      if (name === previous) child.repeated = true;
      else if (seen.has(name)) use.scattered = true;
      else child.present++;
      if (previous !== null && name !== previous) {
        const after = use.followers.get(previous) ?? new Set();
        use.followers.set(previous, after.add(name));
      }
      seen.add(name);
      previous = name;
    }
    for (const child of parent.children) visit(child);
  };
  visit(doc.documentElement);
  return uses;
}

/** The child names in an order every element of the document follows, or null when there is none. */
function commonOrder({ children, followers, scattered }: ElementUse): string[] | null {
  if (scattered) return null;
  const before = new Map([...children.keys()].map((name) => [name, 0]));
  for (const names of followers.values()) for (const name of names) before.set(name, before.get(name)! + 1);
  const order = [...children.keys()].filter((name) => !before.get(name));
  for (const name of order) {
    for (const next of followers.get(name) ?? []) {
      before.set(next, before.get(next)! - 1);
      if (!before.get(next)) order.push(next);
    }
  }
  return order.length === children.size ? order : null;
}

function contentModel(use: ElementUse): string {
  const names = [...use.children.keys()];
  if (!names.length) return use.content ? "(#PCDATA)" : "EMPTY";
  if (use.text) return `(#PCDATA | ${names.join(" | ")})*`;
  const order = commonOrder(use);
  if (!order) return `(${names.join(" | ")})*`;
  const particle = (name: string) => {
    const { present, repeated } = use.children.get(name)!;
    return name + (present < use.count ? (repeated ? "*" : "?") : repeated ? "+" : "");
  };
  return `(${order.map(particle).join(", ")})`;
}

/** XML prescribes the types of its own attributes. */
const ATTRIBUTE_TYPES = new Map([
  ["xml:space", "(default | preserve)"],
  ["xml:id", "ID"],
]);

export function documentType(doc: Document, indent: string, lineBreak: string): string {
  const lines = [`<!DOCTYPE ${doc.documentElement.tagName} [`];
  for (const [element, use] of collect(doc)) {
    lines.push(`${indent}<!ELEMENT ${element} ${contentModel(use)}>`);
    const attributes = [...use.attributes].map(
      ([name, count]) =>
        `${name} ${ATTRIBUTE_TYPES.get(name) ?? "CDATA"} ${count === use.count ? "#REQUIRED" : "#IMPLIED"}`,
    );
    if (!attributes.length) continue;
    const separator = attributes.length === 1 ? " " : lineBreak + indent + indent;
    lines.push(`${indent}<!ATTLIST ${[element, ...attributes].join(separator)}>`);
  }
  return [...lines, "]>"].join(lineBreak);
}
