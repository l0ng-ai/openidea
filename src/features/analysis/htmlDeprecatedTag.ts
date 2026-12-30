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
  ["big", { tag: "span", style: "font-size: larger" }],
  ["center", { tag: "div", style: "text-align: center" }],
  ["nobr", { tag: "span", style: "white-space: nowrap" }],
]);
/** The rest of the standard's list of obsolete elements, without the ruby ones, which W3C still specifies. */
const NO_FIX =
  "applet basefont bgsound blink frame frameset isindex keygen marquee menuitem multicol nextid noembed noframes param plaintext spacer xmp";
const OBSOLETE = new Set([...RENAMED.keys(), ...STYLED.keys(), "font", ...NO_FIX.split(" ")]);

/** Elements whose content isn't HTML of this page: foreign content, and what browsers take as text. */
const OPAQUE = new Set(["svg", "math", "noembed", "noframes", "plaintext", "xmp"]);

/** HTML 4 and XHTML 1, which have these elements, unlike `<!DOCTYPE html>`. */
const OLD_DOCTYPE = /^<!doctype\s+html\s+public\b/i;

/**
 * `text-align` doesn't center tables and blocks with a width of their own, as `<center>` does. A class or an id
 * may give a block its width.
 */
const SIZED_BLOCK = /<(?:table|hr)\b|\b(?:width|inline-size)\s*:|\s(?:class|id)\s*=/i;

/** What `<font size>` stands for, from 1 to 7. */
const FONT_SIZES = ["x-small", "small", "medium", "large", "x-large", "xx-large", "xxx-large"];
/** Colors that mean the same in `<font color>` and in CSS. HTML also takes `chucknorris`. */
const COLOR =
  /^(?:#(?:[\da-f]{3}|[\da-f]{6})|aqua|black|blue|brown|fuchsia|gray|green|lime|maroon|navy|olive|orange|pink|purple|red|silver|teal|white|yellow)$/i;
const FONT_FAMILIES = /^[a-z][\w-]*(?: [a-z][\w-]*)*(?:\s*,\s*[a-z][\w-]*(?: [a-z][\w-]*)*)*$/i;
/**
 * Attributes that keep a tag's look from being known here: style sheet rules for a class or an id win over
 * `<font color>` but not over `style`, frameworks and template engines set attributes with `:color`,
 * `[style.color]`, `data-th-color`, `th:attr` or `{{#if a}}color="red"{{/if}}`.
 */
const UNKNOWN_LOOK = /class|^id$|.(?:color|face|size|style)|attr|[^\w:.@#*()[\]-]/;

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

  // The parser ends a tag at the `%>` of `<font <%= attributes %> color="red">`.
  if (text.slice(open.from + 1, open.to).includes("<")) return null;
  const attributes = attributesOf(open, text);
  const names = attributes.map((a) => a.name);
  if (new Set(names).size < names.length || names.some((n) => UNKNOWN_LOOK.test(n))) return null;
  const styled = STYLED.get(name);
  if (styled) {
    if (name === "center" && SIZED_BLOCK.test(text.slice(open.to, element.to))) return null;
    const changes = styleChanges(styled.style, attributes, open);
    return changes && { tag: null, changes: [...rename(styled.tag), ...changes] };
  }
  if (name !== "font") return null;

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
    return { from: from - space, to };
  });
  return { tag: null, changes: [...rename("span"), ...removed, ...changes] };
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
