/** Java class and package names written in Spring bean XML and `web.xml`. */

/** Spring bean definitions and the servlet deployment descriptor (or a fragment of it). */
const ROOT = /^(?:[\w.-]+:)?(?:beans|web-app|web-fragment)$/;

/** Whether `text` is a Spring bean XML or `web.xml` file, by its root element. */
export function isJavaXml(text: string): boolean {
  let at = 0;
  // Skip the declaration, comments, processing instructions and the DOCTYPE (with its internal subset).
  for (;;) {
    while (at < text.length && /\s/.test(text[at]!)) at++;
    const after = (close: string, from = at) => {
      const i = text.indexOf(close, from);
      return i < 0 ? null : i + close.length;
    };
    if (!text.startsWith("<!", at) && !text.startsWith("<?", at)) break;
    const end = text.startsWith("<!--", at)
      ? after("-->", at + 4)
      : text.startsWith("<?", at)
        ? after("?>")
        : doctypeEnd(text, at, after);
    if (end === null) return false;
    at = end;
  }
  const root = /^<([\w.:-]+)/.exec(text.slice(at, at + 128))?.[1];
  return !!root && ROOT.test(root);
}

function doctypeEnd(text: string, at: number, after: (close: string, from?: number) => number | null): number | null {
  const subset = text.indexOf("[", at);
  const close = text.indexOf(">", at);
  if (close < 0) return null;
  if (subset < 0 || close < subset) return close + 1;
  const end = after("]", subset);
  return end === null ? null : after(">", end);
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
  // As for a Java import (`packageSegmentAt`): from the first capitalised segment on, and after
  // `$`, segments are types. A list entry may be a bare package (`base-package`), so unlike an
  // import the last segment of an all-lowercase name is a package.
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
  if (text.lastIndexOf("<!--", from) > text.lastIndexOf("-->", from)) return false;
  if (text.lastIndexOf("<![CDATA[", from) > text.lastIndexOf("]]>", from)) return false;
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
