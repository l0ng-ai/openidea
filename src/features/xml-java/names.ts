/** Java class and package names written in the XML files Java frameworks read: Spring beans, `web.xml`, logback, JPA… */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import { firstTypeSegment } from "@/editor/lsp/javaPackageNavigation";
import { JAVA_NAME } from "@/editor/refactor/identifiers";

/** What a value names: a class, a package, or (a logger's name) either, told apart by a capitalised segment. */
type Kind = "class" | "package" | "either";

/**
 * The files whose values are Java names, by root element. The rest matches the place of a value:
 * `element` for its text, `element@attribute` for an attribute, the element without its prefix.
 */
const FILES: ({ root: RegExp } & Partial<Record<Kind, RegExp>>)[] = [
  {
    // Spring's beans, context, util, aop and jee namespaces; CDI's `beans.xml`; the servlet deployment descriptor.
    root: /^(?:beans|web-app|web-fragment)$/,
    class:
      /@(?:class|type|key-type|value-type|implement-interface|default-impl|expected-type|proxy-interface|[\w-]+-class)$|^(?:class|stereotype|exception-type|[\w-]+-class)$/,
    package: /@base-package$/,
  },
  {
    // Logback, Log4j 1 (`log4j:configuration`) and Log4j 2, which ignores the case of its elements.
    // The mappers of a MyBatis configuration, the same root, are left to a MyBatis plugin.
    root: /^(?:configuration|included)$/i,
    class: /^(?!mapper@).*@(?:class|converterClass|actionClass|renderedClass|renderingClass)$/,
    package: /^configuration@packages$/i,
    either: /^(?:(?:async)?logger|category)@name$/i,
  },
  // JPA's persistence.xml and orm.xml.
  { root: /^persistence$/, class: /^(?:class|provider)$/ },
  {
    root: /^entity-mappings$/,
    class: /@(?:class|converter|target-entity|target-class|result-class|entity-class)$|^result-class$/,
    package: /^package$/,
  },
  // hibernate.cfg.xml and *.hbm.xml.
  { root: /^hibernate-configuration$/, class: /@class$/, package: /^mapping@package$/ },
  {
    root: /^hibernate-mapping$/,
    class: /^(?:class|(?:joined-|union-)?subclass)@name$|@(?:class|type|collection-type|extends|persister|proxy)$/,
    package: /^hibernate-mapping@package$/,
  },
  {
    root: /^faces-config$/,
    class:
      /^(?:[\w-]+-(?:class|factory)|(?:action|phase)-listener|(?:navigation|view|resource|search-expression)-handler|state-manager|(?:el|property|variable)-resolver)$/,
  },
  // Struts 2.
  { root: /^struts$/, class: /@(?:class|type|exception)$/ },
  // TestNG.
  {
    root: /^suite$/,
    class: /^(?:class|selector-class)@name$|^listener@class-name$/,
    package: /^package@name$/,
  },
];
/** A character of a Java name, `$` and `.` included. */
const NAME_CHAR = /[\p{L}\p{Nl}\p{Sc}\p{Pc}\p{Nd}\p{Mn}\p{Mc}.]/u;

/** One segment of a Java name: `acme` of `com.acme.Foo`. */
export interface NameSegment {
  from: number;
  to: number;
  /** The name up to and including the segment: `com.acme`, or `com.acme.Outer$Inner` on `Inner`. */
  name: string;
  /** Whether the segment names a type: in a class field the last one, those after `$` and from a capitalised one on. */
  type: boolean;
  /** Whether `type` is a guess from the capitals: a logger is named after a class or a package. */
  guessed: boolean;
  /** The package of the whole name: `com.acme` of `com.acme.Foo`, the whole name when it has no type. */
  within: string;
}

const localName = (name: string) => name.slice(name.indexOf(":") + 1);

function fileOf(state: EditorState, tree: Tree) {
  const tag = tree.topNode.getChild("Element")?.firstChild?.getChild("TagName");
  const root = tag && localName(state.sliceDoc(tag.from, tag.to));
  return root ? FILES.find((file) => file.root.test(root)) : undefined;
}

/** The attribute value (inside its quotes) or element text at `pos` that holds Java names. */
function valueAt(state: EditorState, tree: Tree, pos: number): { from: number; to: number; kind: Kind } | null {
  const file = fileOf(state, tree);
  if (!file) return null;
  const kindOf = (place: string) =>
    (["class", "package", "either"] as const).find((kind) => file[kind]?.test(place)) ?? null;
  for (const side of [-1, 1] as const) {
    const node = tree.resolveInner(pos, side);
    if (node.name === "AttributeValue") {
      const tag = node.parent?.parent?.getChild("TagName");
      const name = node.parent?.getChild("AttributeName");
      const quote = state.sliceDoc(node.from, node.from + 1);
      const closed = node.to - node.from > 1 && state.sliceDoc(node.to - 1, node.to) === quote;
      if (!tag || !name || !closed || !/["']/.test(quote)) return null;
      // The attribute keeps its prefix: `p:type` sets a property, it is none of the bean's own.
      const kind = kindOf(`${localName(state.sliceDoc(tag.from, tag.to))}@${state.sliceDoc(name.from, name.to)}`);
      return kind && pos > node.from && pos < node.to ? { from: node.from + 1, to: node.to - 1, kind } : null;
    }
    if (node.name === "Text") {
      const tag = node.parent?.getChild("OpenTag")?.getChild("TagName");
      const kind = tag ? kindOf(localName(state.sliceDoc(tag.from, tag.to))) : null;
      return kind && { from: node.from, to: node.to, kind };
    }
  }
  return null;
}

/**
 * The segment at `pos` of a Java name in one of `FILES`: a whole attribute value
 * or element text, or one entry of a list (`base-package="a.b, c.d"`).
 */
export function javaSegmentAt(state: EditorState, pos: number, tree: Tree = syntaxTree(state)): NameSegment | null {
  const value = valueAt(state, tree, pos);
  if (!value) return null;
  const text = state.sliceDoc(value.from, value.to);
  const at = pos - value.from;
  let from = at;
  let to = at;
  while (from > 0 && NAME_CHAR.test(text[from - 1]!)) from--;
  while (to < text.length && NAME_CHAR.test(text[to]!)) to++;
  // `com.acme.*`: the package and those below it.
  const wildcard = value.kind === "package" && text.startsWith(".*", to - 1);
  const name = text.slice(from, wildcard ? to - 1 : to);
  const edge = (c: string | undefined) => c === undefined || /[\s,;]/.test(c);
  const parts = name.split(/[.$]/);
  if (
    parts.length < 2 ||
    !parts.every((part) => JAVA_NAME.test(part)) ||
    !edge(text[from - 1]) ||
    !edge(text[wildcard ? to + 1 : to])
  )
    return null;
  return segmentOf(name, value.from + from, pos, value.kind);
}

function segmentOf(name: string, start: number, pos: number, kind: Kind): NameSegment | null {
  const parts = name.split(/(?=[.$])/);
  // A class field splits as a Java import does (`Outer$Inner` is one segment there, a type from
  // its start); a package list (`base-package="com.ACME.web"`) names packages only.
  const dotted = kind === "package" ? -1 : firstTypeSegment(name.split("."), kind === "class");
  let dot = -1;
  const type = dotted < 0 ? -1 : parts.findIndex((part) => (dot += part.startsWith("$") ? 0 : 1) >= dotted);
  const within = (type < 0 ? parts : parts.slice(0, type)).join("");
  let at = start;
  for (let i = 0; i < parts.length; i++) {
    const from = i === 0 ? at : at + 1;
    const to = at + parts[i]!.length;
    if (pos >= from && pos <= to)
      return {
        from,
        to,
        name: parts.slice(0, i + 1).join(""),
        type: type >= 0 && i >= type,
        guessed: kind === "either",
        within,
      };
    at = to;
  }
  return null;
}
