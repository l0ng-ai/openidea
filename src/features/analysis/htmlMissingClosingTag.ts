/**
 * IDEA's "Missing closing tag" (`HtmlMissingClosingTag`) for HTML files: `<li>` or `<p>` whose
 * closing tag is left out, as HTML allows. Alt+Enter writes it where the element ends.
 */
import { htmlLanguage } from "@codemirror/lang-html";
import type { Extension, Text } from "@codemirror/state";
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
import { HTML_MISSING_CLOSING_TAG_INSPECTION, HTML_MISSING_CLOSING_TAG_PRODUCER } from "@/platform/inspections";
import { TEMPLATE_BLOCK } from "./htmlDuplicateId";

const DEBOUNCE_MS = 300;
/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;

/** The parser with every closing tag as a node: which element one ends is decided here, as browsers do. */
const parser = htmlLanguage.parser.configure({ dialect: "noMatch" });

const words = (list: string) => list.split(" ");

/** Elements that browsers end without a closing tag. */
const OPTIONAL = new Set(
  words("body caption colgroup dd dt head html li optgroup option p rp rt tbody td tfoot th thead tr"),
);
const VOID = new Set(
  words("area base basefont bgsound br col embed frame hr img input link meta param source track wbr"),
);
/** What an open `<head>` or `<colgroup>` can hold; any other start tag ends it. */
const CONTENT = new Map([
  ["head", new Set(words("base basefont bgsound link meta noscript script style template title"))],
  ["colgroup", new Set(["col", "template"])],
]);

const BLOCKS = words(
  "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 " +
    "h4 h5 h6 header hgroup hr listing main menu nav ol p plaintext pre search section summary table ul xmp",
);
/** Start tags that end an open `<p>`. */
const ENDS_P = new Set([...BLOCKS, "dd", "dt", "li"]);
const TABLE_SECTIONS = words("caption colgroup tbody tfoot thead");
const TABLE_PARTS = new Set([...TABLE_SECTIONS, "td", "th", "tr"]);
/** A tag inside one of these doesn't end an element around it. */
const SCOPE = new Set(words("applet caption html marquee object select table td template th"));
const BUTTON_SCOPE = new Set([...SCOPE, "button"]);
const TABLE_SCOPE = new Set(["table", "template"]);
/** The closing tag of an inline element, such as `</span>`, doesn't end these. */
const SPECIAL = new Set([...ENDS_P, ...SCOPE, ...TABLE_PARTS, "body", "button", "head"]);
/** Where the closing tags with a scope of their own look for their element. */
const CLOSE_WITHIN = new Map<string, ReadonlySet<string>>([
  ...["table", ...TABLE_PARTS].map((name) => [name, TABLE_SCOPE] as const),
  ["li", new Set([...SCOPE, "ol", "ul"])],
  ["p", BUTTON_SCOPE],
]);
const LIST_SCOPE = new Set([...SPECIAL].filter((name) => !["address", "div", "p"].includes(name)));

const P = new Set(["p"]);
/** The open element that a start tag ends, and the elements it isn't looked for around. */
const ENDS = new Map<string, readonly [ends: ReadonlySet<string>, within: ReadonlySet<string>]>([
  ["li", [new Set(["li"]), LIST_SCOPE]],
  ...words("dd dt").map((name) => [name, [new Set(["dd", "dt"]), LIST_SCOPE]] as const),
  ...words("td th").map((name) => [name, [new Set(["td", "th"]), new Set([...TABLE_SCOPE, "tr"])]] as const),
  ["tr", [new Set(["tr", "caption", "colgroup"]), new Set([...TABLE_SCOPE, "tbody", "tfoot", "thead"])]],
  ...TABLE_SECTIONS.map((name) => [name, [new Set(TABLE_SECTIONS), TABLE_SCOPE]] as const),
]);
/** The same for the tags that end only the element they are directly in. */
const ENDS_PARENT = new Map([
  ["option", ["option"]],
  ["optgroup", ["option", "optgroup"]],
  ["hr", ["option", "optgroup"]],
  ["rt", ["rt", "rp"]],
  ["rp", ["rt", "rp"]],
]);

interface OpenElement {
  name: string;
  /** The name in the start tag. */
  from: number;
  to: number;
  contentFrom: number;
  /** Whether a closing tag must not be offered: a browser and the author see different ends. */
  unclear: boolean;
}

export interface MissingClosingTag {
  /** The name in the start tag. */
  from: number;
  to: number;
  /** Where the closing tag goes: after the element's content, before the white space that follows. */
  end: number;
  /** The name as the start tag spells it. */
  name: string;
}

/** Elements of `doc` without their optional closing tag, in source order. */
export function missingClosingTags(doc: Text): MissingClosingTag[] {
  const text = doc.toString();
  // A template's branches may each open an element that one closing tag ends.
  if (TEMPLATE_BLOCK.test(text)) return [];
  const open: OpenElement[] = [];
  const found: { element: OpenElement; parent: OpenElement | undefined; end: number }[] = [];

  /** Ends the open elements from `index` on at `at`, all without a closing tag of their own. */
  const endFrom = (index: number, at: number) => {
    let known = true;
    for (const element of open.splice(index).reverse()) {
      // A `<b>` that isn't closed goes on in the next element, so what is around it has no clear end.
      known &&= OPTIONAL.has(element.name);
      if (!known || element.unclear) continue;
      let end = at;
      while (end > element.contentFrom && /[ \t\n\f\r]/.test(text[end - 1]!)) end--;
      found.push({ element, parent: open[index - 1], end });
    }
  };
  /** The index of the innermost open element in `names`, or -1 when one in `within` comes first. */
  const find = (names: ReadonlySet<string>, within: ReadonlySet<string>) => {
    const index = open.findLastIndex(({ name }) => names.has(name) || within.has(name));
    return index >= 0 && names.has(open[index]!.name) ? index : -1;
  };

  const start = (tag: SyntaxNode, name: string, from: number, to: number) => {
    const end = (index: number) => {
      if (index >= 0) endFrom(index, tag.from);
    };
    const content = CONTENT.get(open.at(-1)?.name ?? "");
    if (content && !content.has(name)) end(open.length - 1);
    for (const parent of ENDS_PARENT.get(name) ?? []) if (open.at(-1)?.name === parent) end(open.length - 1);
    const ends = ENDS.get(name);
    if (ends) end(find(...ends));
    if (ENDS_P.has(name)) end(find(P, BUTTON_SCOPE));
    if (VOID.has(name) || tag.lastChild!.name === "SelfClosingEndTag") return;
    // The author of `<p/>` takes it for a whole element.
    open.push({ name, from, to, contentFrom: tag.to, unclear: text.startsWith("/>", tag.to - 2) });
  };

  const close = (tag: SyntaxNode, name: string) => {
    const index = find(new Set([name]), CLOSE_WITHIN.get(name) ?? (SPECIAL.has(name) ? SCOPE : SPECIAL));
    if (index >= 0) {
      endFrom(index + 1, tag.from);
      open.pop();
      return;
    }
    // Browsers skip `</span>` in `<span><p>text</span>`.
    const skipped = open.findLastIndex((element) => element.name === name);
    if (skipped >= 0) for (const element of open.slice(skipped)) element.unclear = true;
    // In `<p><div></div></p>` the closing tag is there, only too late.
    const late = found.findLastIndex(({ element, parent }) => element.name === name && parent === open.at(-1));
    if (late >= 0) found.splice(late, 1);
  };

  let complete = true;
  parser.parse(text).iterate({
    enter: ({ name: type, from, to, node }) => {
      // Text ends an open `<head>` too.
      if (type === "Text" && open.at(-1)?.name === "head") {
        const content = text.slice(from, to).search(/[^ \t\n\f\r]/);
        if (content >= 0) endFrom(open.length - 1, from + content);
      }
      if (type === "Comment") complete &&= text.endsWith("-->", to);
      const opens = type === "OpenTag" || type === "SelfClosingTag";
      if (!opens && type !== "CloseTag") return;
      const tagName = node.getChild("TagName");
      if (!tagName || !/EndTag$/.test(node.lastChild!.name)) {
        complete = false;
        return;
      }
      const name = text.slice(tagName.from, tagName.to).toLowerCase();
      if (opens) start(node, name, tagName.from, tagName.to);
      else close(node, name);
    },
  });
  // While a tag or a comment is being typed, it takes in what follows.
  if (!complete) return [];
  endFrom(0, text.length);
  return found
    .map(({ element: { from, to }, end }) => ({ from, to, end, name: text.slice(from, to) }))
    .sort((a, b) => a.from - b.from);
}

/** Reports missing closing tags and adds them from Alt+Enter. */
export function htmlMissingClosingTagExtension({
  path,
  language,
  virtual,
  readOnly,
  doc: id,
}: EditorDocContext): Extension {
  if (language !== "html" || virtual || readOnly || id < 0) return [];
  let latest: { doc: Text; tags: MissingClosingTag[] } | undefined;
  const findingsIn = (doc: Text) => {
    if (latest?.doc !== doc) latest = { doc, tags: doc.length > MAX_LENGTH ? [] : missingClosingTags(doc) };
    return latest.tags;
  };
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, HTML_MISSING_CLOSING_TAG_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      const { doc } = view.state;
      setFileDiagnostics(
        path,
        HTML_MISSING_CLOSING_TAG_PRODUCER,
        findingsIn(doc).map(({ from, to, name }) => ({
          range: offsetsToRange(doc, from, to),
          severity: "hint",
          message: tx`Element <${name}> is missing an end tag`,
          source: "HTML",
          code: HTML_MISSING_CLOSING_TAG_INSPECTION,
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
      inspectionsAt(path, doc, pos).some((i) => i.id === HTML_MISSING_CLOSING_TAG_INSPECTION);
    if (locked) return [];
    return findingsIn(doc)
      .filter((tag) => from <= tag.to && to >= tag.from && reported(tag.from))
      .map(({ from: start, name, end }) => ({
        id: `html.missingClosingTag:${start}`,
        label: tx`Add </${name}>`,
        quickFix: true,
        run: () => {
          // The document may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          view.dispatch({ changes: { from: end, insert: `</${name}>` }, userEvent: "input" });
        },
      }));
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
