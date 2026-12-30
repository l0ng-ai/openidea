/**
 * JetBrains' "Obsolete tag" inspection (`HtmlDeprecatedTag`): an element that the HTML standard no
 * longer has, such as `<center>` or `<font>`. Alt+Enter replaces the ones that have an equivalent,
 * with another tag or with CSS.
 */
import { htmlLanguage } from "@codemirror/lang-html";
import type { ChangeSpec, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { HTML_DEPRECATED_TAG_INSPECTION, HTML_DEPRECATED_TAG_PRODUCER } from "@/platform/inspections";

const DEBOUNCE_MS = 300;
/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;

const words = (list: string) => list.split(" ");

/** Obsolete elements with one that browsers show the same way. */
const RENAMED = new Map([
  ["acronym", "abbr"],
  ["dir", "ul"],
  ["listing", "pre"],
  ["strike", "s"],
  ["tt", "code"],
]);
/** Obsolete elements that are only a style, `font` aside. */
const STYLED = new Map([
  ["big", { tag: "span" as const, style: "font-size: larger" }],
  ["center", { tag: "div" as const, style: "text-align: center" }],
  ["nobr", { tag: "span" as const, style: "white-space: nowrap" }],
]);
/** The rest of the standard's list of obsolete elements, without the ruby ones, which W3C still specifies. */
const NO_FIX = words(
  "applet basefont bgsound blink frame frameset isindex keygen marquee menuitem multicol nextid noembed noframes param plaintext spacer xmp",
);
const OBSOLETE = new Set([...RENAMED.keys(), ...STYLED.keys(), "font", ...NO_FIX]);

/** Elements whose content isn't HTML of this page: foreign content, and what browsers take as text. */
const OPAQUE = new Set(["svg", "math", "iframe", "noembed", "noframes", "plaintext", "title", "xmp"]);

/** HTML 4 and XHTML 1, which have these elements, unlike `<!DOCTYPE html>`. */
const OLD_DOCTYPE = /^<!doctype\s+html\s+public\b/i;

/** Text-level elements. Browsers end a `<font>` around a block in other places than a `<span>`. */
const INLINE = words(
  "a abbr acronym b bdi bdo big br cite code del dfn em font i img ins kbd mark nobr q s samp small span strike strong sub sup time tt u var wbr",
);
const VOID = new Set(["br", "img", "wbr"]);
/** What can be in an element that CSS replaces. `text-align` centers these like `<center>`, but not a table. */
const CONTENT = {
  span: new Set(INLINE),
  div: new Set([...INLINE, ...words("blockquote div h1 h2 h3 h4 h5 h6 li ol p ul")]),
};
/**
 * Attributes that leave the look alone or that the fix knows. With others it is unknown: style sheet rules for a
 * class win over `<font color>` but not over `style`, a class can set a width, frameworks and template engines
 * bind attributes.
 */
const KNOWN_ATTRIBUTES = new Set(words("alt color dir face height href lang rel size src target title width"));

/** What `<font size>` stands for, from 1 to 7. */
const FONT_SIZES = ["x-small", "small", "medium", "large", "x-large", "xx-large", "xxx-large"];
/** Colors that mean the same in `<font color>` and in CSS. HTML also takes `chucknorris`. */
const COLOR =
  /^(?:#(?:[\da-f]{3}|[\da-f]{6})|aqua|black|blue|brown|fuchsia|gray|green|lime|maroon|navy|olive|orange|pink|purple|red|silver|teal|white|yellow)$/i;
const FONT_FAMILIES = /^[a-z][\w-]*(?: [a-z][\w-]*)*(?:\s*,\s*[a-z][\w-]*(?: [a-z][\w-]*)*)*$/i;

export interface DeprecatedTag {
  /** The name in the start tag. */
  from: number;
  to: number;
  fix: { /** The tag to use instead, or null for CSS. */ tag: string | null; changes: ChangeSpec[] } | null;
}

interface Attribute {
  /** Lower-cased. */
  name: string;
  from: number;
  to: number;
  /** Of the text between the quotes; null without quotes. */
  quoted: { from: number; to: number } | null;
  value: string;
}

const findingsOf = new WeakMap<Text, DeprecatedTag[]>();

/** The obsolete elements of `doc`, in source order. */
export function deprecatedTags(doc: Text): DeprecatedTag[] {
  let findings = findingsOf.get(doc);
  if (!findings) findingsOf.set(doc, (findings = inspect(doc.toString())));
  return findings;
}

function inspect(text: string): DeprecatedTag[] {
  const found: { name: string; tagName: SyntaxNode; element: SyntaxNode }[] = [];
  /** Names with a start or an end tag on its own: which tags belong together is a guess. */
  const unpaired = new Set<string>();
  let old = false;
  htmlLanguage.parser.parse(text).iterate({
    enter: ({ name: type, from, to, node }) => {
      if (type === "DoctypeDecl") old ||= OLD_DOCTYPE.test(text.slice(from, to));
      if (type === "MismatchedCloseTag" || type === "StrayCloseTag") unpaired.add(nameIn(node, text));
      if (type !== "Element") return;
      const tag = node.getChild("OpenTag") ?? node.getChild("SelfClosingTag");
      const tagName = tag?.getChild("TagName");
      if (!tag || !tagName) return;
      const name = nameIn(tag, text);
      if (OBSOLETE.has(name)) {
        found.push({ name, tagName, element: node });
        if (!node.getChild("CloseTag")) unpaired.add(name);
      }
      if (OPAQUE.has(name)) return false;
    },
  });
  if (old) return [];
  return found.map(({ name, tagName, element }) => ({
    from: tagName.from,
    to: tagName.to,
    fix: unpaired.has(name) ? null : fixOf(name, element, text),
  }));
}

/** The lower-cased name of a start or end tag. */
function nameIn(tag: SyntaxNode, text: string): string {
  const child = tag.getChild("TagName");
  return child ? text.slice(child.from, child.to).toLowerCase() : "";
}

function fixOf(name: string, element: SyntaxNode, text: string): DeprecatedTag["fix"] {
  const open = element.getChild("OpenTag")!;
  const rename = (tag: string): ChangeSpec[] =>
    [open, element.getChild("CloseTag")!].map((node) => {
      const { from, to } = node.getChild("TagName")!;
      return { from, to, insert: tag };
    });
  const tag = RENAMED.get(name);
  if (tag) return { tag, changes: rename(tag) };

  const styled = STYLED.get(name) ?? (name === "font" ? { tag: "span" as const, style: "" } : null);
  if (!styled || !lookIsKnown(element, CONTENT[styled.tag], text)) return null;
  const attributes = attributesOf(open, text);
  if (new Set(attributes.map((a) => a.name)).size < attributes.length) return null;
  if (styled.style) {
    const changes = styleChanges(styled.style, attributes, open);
    return changes && { tag: null, changes: [...rename(styled.tag), ...changes] };
  }

  const declarations: string[] = [];
  const replaced = attributes.filter((a) => /^(?:color|face|size)$/.test(a.name));
  for (const attribute of replaced) {
    const declaration = fontDeclaration(attribute.name, attribute.value.trim());
    if (!declaration) return null;
    declarations.push(declaration);
  }
  const changes = declarations.length ? styleChanges(declarations.join("; "), attributes, open) : [];
  if (!changes) return null;
  const removed = replaced.map(({ from, to }) => {
    const space = /\s*$/.exec(text.slice(open.from, from))![0].length;
    // Nothing has to separate a quoted value from the next attribute.
    return { from: from - space, to, insert: /[\s/>]/.test(text[to]!) ? "" : " " };
  });
  return { tag: null, changes: [...rename("span"), ...removed, ...changes] };
}

/** Whether only what the fix knows decides how `element` and its content look. */
function lookIsKnown(element: SyntaxNode, content: ReadonlySet<string>, text: string): boolean {
  let known = true;
  element.cursor().iterate(({ name: type, node }) => {
    if (!known || type !== "Element") return known;
    const open = node.getChild("OpenTag") ?? node.getChild("SelfClosingTag");
    const name = open ? nameIn(open, text) : "";
    const own = node.from === element.from;
    known =
      // The start tag has no end where a template tag follows, as in `<font <%= attributes %> color="red">`.
      !!(open?.getChild("EndTag") ?? open?.getChild("SelfClosingEndTag")) &&
      (own || content.has(name)) &&
      (VOID.has(name) || !!node.getChild("CloseTag")) &&
      attributesOf(open!, text).every((a) => KNOWN_ATTRIBUTES.has(a.name) || (own && a.name === "style"));
    return known;
  });
  return known;
}

/** The CSS for an attribute of `<font>`, or null if its value means something else there. */
function fontDeclaration(name: string, value: string): string | null {
  if (name === "color") {
    const color = /^[\da-f]{6}$/i.test(value) ? `#${value}` : value;
    return COLOR.test(color) ? `color: ${color}` : null;
  }
  if (name === "face") return FONT_FAMILIES.test(value) ? `font-family: ${value}` : null;
  if (!/^[+-]?\d+$/.test(value)) return null;
  // `+1` and `-1` count from the default size, 3.
  const size = Number(value) + (/^\d/.test(value) ? 0 : 3);
  return `font-size: ${FONT_SIZES[Math.min(Math.max(size, 1), 7) - 1]}`;
}

/** Adds `style` before the tag's own declarations, which take precedence; null if they have no quotes. */
function styleChanges(style: string, attributes: readonly Attribute[], open: SyntaxNode): ChangeSpec[] | null {
  const own = attributes.find((a) => a.name === "style");
  if (!own) return [{ from: open.getChild("TagName")!.to, insert: ` style="${style}"` }];
  if (!own.quoted) return null;
  return [own.value.trim() ? { from: own.quoted.from, insert: `${style}; ` } : { ...own.quoted, insert: style }];
}

function attributesOf(tag: SyntaxNode, text: string): Attribute[] {
  return tag.getChildren("Attribute").map((node) => {
    const nameNode = node.getChild("AttributeName");
    const quotedNode = node.getChild("AttributeValue");
    const valueNode = quotedNode ?? node.getChild("UnquotedAttributeValue");
    const quoted = quotedNode && { from: quotedNode.from + 1, to: quotedNode.to - 1 };
    const range = quoted ?? valueNode;
    return {
      name: nameNode ? text.slice(nameNode.from, nameNode.to).toLowerCase() : "",
      from: node.from,
      to: node.to,
      quoted,
      value: range ? text.slice(range.from, range.to) : "",
    };
  });
}

// --- the editor plugin -------------------------------------------------------

/** Marks obsolete tags and offers their replacement. */
export function htmlDeprecatedTagExtension({
  path,
  language,
  virtual,
  readOnly,
  doc: id,
}: EditorDocContext): Extension {
  if (language !== "html" || virtual || readOnly || id < 0) return [];
  const findingsIn = (doc: Text) => (doc.length > MAX_LENGTH ? [] : deprecatedTags(doc));
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, HTML_DEPRECATED_TAG_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      const { doc } = view.state;
      setFileDiagnostics(
        path,
        HTML_DEPRECATED_TAG_PRODUCER,
        findingsIn(doc).map(({ from, to }) => ({
          range: offsetsToRange(doc, from, to),
          severity: "warning",
          message: tx`Obsolete tag`,
          source: "HTML",
          code: HTML_DEPRECATED_TAG_INSPECTION,
          deprecated: true,
        })),
      );
    };
    run();
    return {
      update: ({ docChanged }) => {
        if (!docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(run, DEBOUNCE_MS);
      },
      destroy: () => {
        clearTimeout(timer);
        release();
      },
    };
  });

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    const { doc, readOnly: locked } = view.state;
    const reported = (pos: number) =>
      inspectionsAt(path, doc, pos).some((i) => i.id === HTML_DEPRECATED_TAG_INSPECTION);
    if (locked) return [];
    return findingsIn(doc).flatMap(({ from: start, to: end, fix }) => {
      if (!fix || from > end || to < start || !reported(start)) return [];
      return {
        id: `html.deprecatedTag:${start}`,
        label: fix.tag ? tx`Replace with '${fix.tag}'` : tx`Replace with CSS`,
        quickFix: true,
        run: () => {
          // The document may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          view.dispatch({ changes: fix.changes, userEvent: "input" });
        },
      };
    });
  };

  return [
    plugin,
    quickFixProviders.of(fixes),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
