/** Java class and package names written in Spring bean XML and `web.xml`. */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { Tree } from "@lezer/common";

/** Spring bean definitions and the servlet deployment descriptor (or a fragment of it). */
const ROOT = /^(?:[\w.-]+:)?(?:beans|web-app|web-fragment)$/;
/** Attributes naming classes or packages: Spring's beans, context, util, aop and jee namespaces. */
const NAME_ATTRIBUTE =
  /^(?:class|base-package|type|key-type|value-type|implement-interface|default-impl|expected-type|proxy-interface|[\w-]+-class)$/;
/** Elements whose text names a class: `web.xml`'s `servlet-class`, `filter-class`, `listener-class`, `exception-type`. */
const NAME_ELEMENT = /^(?:exception-type|[\w-]+-class)$/;
const NAME = /^[A-Za-z_]\w*(?:[.$][A-Za-z_]\w*)+$/;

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

const localName = (name: string) => name.slice(name.indexOf(":") + 1);

function isJavaXml(state: EditorState, tree: Tree): boolean {
  const tag = tree.topNode.getChild("Element")?.firstChild?.getChild("TagName");
  return !!tag && ROOT.test(state.sliceDoc(tag.from, tag.to));
}

/** The attribute value (inside its quotes) or element text at `pos` that holds Java names. */
function valueAt(state: EditorState, tree: Tree, pos: number): { from: number; to: number } | null {
  for (const side of [-1, 1] as const) {
    const node = tree.resolveInner(pos, side);
    if (node.name === "AttributeValue") {
      const name = node.parent?.getChild("AttributeName");
      const quote = state.sliceDoc(node.from, node.from + 1);
      const closed = node.to - node.from > 1 && state.sliceDoc(node.to - 1, node.to) === quote;
      if (
        !name ||
        !closed ||
        !/["']/.test(quote) ||
        !NAME_ATTRIBUTE.test(localName(state.sliceDoc(name.from, name.to)))
      )
        return null;
      return pos > node.from && pos < node.to ? { from: node.from + 1, to: node.to - 1 } : null;
    }
    if (node.name === "Text") {
      const tag = node.parent?.getChild("OpenTag")?.getChild("TagName");
      return tag && NAME_ELEMENT.test(localName(state.sliceDoc(tag.from, tag.to))) ? node : null;
    }
  }
  return null;
}

/**
 * The segment at `pos` of a Java name in a Spring bean XML or `web.xml` file: a whole
 * class-naming attribute value or element text, or one entry of a list (`base-package="a.b, c.d"`).
 */
export function javaSegmentAt(state: EditorState, pos: number, tree: Tree = syntaxTree(state)): NameSegment | null {
  if (!isJavaXml(state, tree)) return null;
  const value = valueAt(state, tree, pos);
  if (!value) return null;
  const text = state.sliceDoc(value.from, value.to);
  const at = pos - value.from;
  let from = at;
  let to = at;
  while (from > 0 && /[\w$.]/.test(text[from - 1]!)) from--;
  while (to < text.length && /[\w$.]/.test(text[to]!)) to++;
  const name = text.slice(from, to);
  const edge = (c: string | undefined) => c === undefined || /[\s,;]/.test(c);
  if (!NAME.test(name) || !edge(text[from - 1]) || !edge(text[to])) return null;
  return segmentOf(name, value.from + from, pos);
}

function segmentOf(name: string, start: number, pos: number): NameSegment | null {
  const parts = name.split(/(?=[.$])/);
  // As for a Java import (`packageSegmentAt`): from the first capitalised segment on, and after
  // `$`, segments are types. A list entry may be a bare package (`base-package`), so unlike an
  // import the last segment of an all-lowercase name is a package.
  const type = parts.findIndex((part) => /^[$]|^\.?[A-Z]/.test(part));
  const within = (type < 0 ? parts : parts.slice(0, type)).join("");
  let at = start;
  for (let i = 0; i < parts.length; i++) {
    const from = i === 0 ? at : at + 1;
    const to = at + parts[i]!.length;
    if (pos >= from && pos <= to)
      return { from, to, name: parts.slice(0, i + 1).join(""), type: type >= 0 && i >= type, within };
    at = to;
  }
  return null;
}
