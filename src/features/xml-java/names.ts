/** Java class and package names written in Spring bean XML and `web.xml`. */

/** Spring bean definitions and the servlet deployment descriptor (or a fragment of it). */
const ROOT = /^(?:[\w.-]+:)?(?:beans|web-app|web-fragment)$/;
const PROLOG = /^(?:\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>)*<([\w.:-]+)/;

/** Whether `text` is a Spring bean XML or `web.xml` file, by its root element. */
export function isJavaXml(text: string): boolean {
  const root = PROLOG.exec(text)?.[1];
  return !!root && ROOT.test(root);
}

/** One segment of a Java name: `acme` of `com.acme.Foo`. */
export interface NameSegment {
  from: number;
  to: number;
  /** The name up to and including the segment: `com.acme`, or `com.acme.Outer$Inner` on `Inner`. */
  name: string;
  /** Whether the segment names a type: it and everything after the first capitalised segment do. */
  type: boolean;
  /** The package of the whole name: `com.acme` of `com.acme.Foo`, the whole name when it has no type. */
  within: string;
}

const NAME = /^[A-Za-z_][\w]*(?:[.$][A-Za-z_][\w]*)+$/;

/**
 * The segment at `offset` of a dotted Java name that is a whole attribute value or text node,
 * or one entry of a list of them (`base-package="a.b, c.d"`). Null elsewhere: in tag and
 * attribute names, comments, and values that hold more than names (`classpath:a/b.xml`).
 */
export function javaSegmentAt(text: string, offset: number): NameSegment | null {
  let from = offset;
  let to = offset;
  while (from > 0 && /[\w$.]/.test(text[from - 1]!)) from--;
  while (to < text.length && /[\w$.]/.test(text[to]!)) to++;
  const name = text.slice(from, to);
  if (!NAME.test(name) || !inValue(text, from, to)) return null;
  const parts = name.split(/(?=[.$])/);
  // Like a Java import: segments from the first capitalised one on, and nested types after `$`, are types.
  const type = parts.findIndex((part) => /^[$]|^\.?[A-Z]/.test(part));
  const within = (type < 0 ? parts : parts.slice(0, type)).join("");
  let at = from;
  for (let i = 0; i < parts.length; i++) {
    const start = i === 0 ? at : at + 1;
    const end = at + parts[i]!.length;
    if (offset >= start && offset <= end)
      return { from: start, to: end, name: parts.slice(0, i + 1).join(""), type: type >= 0 && i >= type, within };
    at = end;
  }
  return null;
}

/** Whether `from`..`to` is a whole attribute value or text node, or one entry of a list in it. */
function inValue(text: string, from: number, to: number): boolean {
  const before = text[from - 1] ?? "";
  const after = text[to] ?? "";
  const lt = text.lastIndexOf("<", from);
  if (text.lastIndexOf(">", from - 1) > lt) return /^[>\s,;]$/.test(before) && /^[<\s,;]$/.test(after);
  if (lt < 0 || text.startsWith("<!", lt)) return false;
  let quote = "";
  for (let i = lt; i < from; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
  }
  if (!quote) return false;
  const edge = new RegExp(`^[${quote}\\s,;]$`);
  return edge.test(before) && edge.test(after);
}
