/**
 * IDEA's "Convert to reference link" and "Convert to inline link" on the Markdown link at the caret:
 * `[text](address "title")` and `[text][label]` with a definition `[label]: address "title"`. Every link with
 * the same address and title, or with the same label, is converted with it.
 */
import { ensureSyntaxTree, language } from "@codemirror/language";
import type { ChangeSpec, EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { IterMode, type SyntaxNode, type Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { frontMatterEnd } from "@/editor/core/cm/markdownFrontMatter";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { PARSE_MS } from "./listNumbering";

const MAX_LABEL = 24;

/** Code blocks may hold trees of their own language, Markdown too. */
const OWN_NODES = IterMode.IgnoreMounts | IterMode.IgnoreOverlays;

interface Target {
  address: string;
  /** With its quotes. */
  title: string;
}

interface Link extends Partial<Target> {
  node: SyntaxNode;
  /** The ends of `[text]`; an address or a label follows. */
  textStart: number;
  textEnd: number;
  text: string;
  /** What a reference names, null for an inline link. */
  label: string | null;
  inTable: boolean;
}

interface Definition extends Target {
  node: SyntaxNode;
  label: string;
}

const isBlank = (text: string) => !text.trim();

/** Labels are compared without case; one that goes on in the next line of a block quote has a `>` in it. */
const normalized = (label: string) =>
  label
    .replace(/\n[\s>]*/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .toUpperCase();

const unwrapped = (address: string) => address.replace(/^<(.*)>$/, "$1");

const sameTarget = (a: Target, b: Target) =>
  unwrapped(a.address).replaceAll(" ", "%20") === unwrapped(b.address).replaceAll(" ", "%20") &&
  a.title.slice(1, -1) === b.title.slice(1, -1);

/** The address and the title in `node` after `start`: the text of a link can have a URL of its own. */
function targetOf(state: EditorState, node: SyntaxNode, start: number): Target {
  const read = (name: string) => {
    const child = node.getChildren(name).find(({ from }) => from >= start);
    return child ? state.sliceDoc(child.from, child.to) : "";
  };
  return { address: read("URL"), title: read("LinkTitle") };
}

function linkOf(state: EditorState, node: SyntaxNode): Link {
  const [open, close, paren] = node.getChildren("LinkMark");
  let inTable = false;
  for (let around = node.parent; around; around = around.parent) inTable ||= around.name === "TableCell";
  const text = state.sliceDoc(open!.to, close!.from);
  const base = { node, text, textStart: open!.to - 1, textEnd: close!.to, inTable };
  if (paren) return { ...base, label: null, ...targetOf(state, node, paren.to) };
  const own = node.getChild("LinkLabel");
  const label = own && own.to - own.from > 2 ? state.sliceDoc(own.from + 1, own.to - 1) : text;
  return { ...base, label: normalized(inTable ? label.replaceAll("\\|", "|") : label) };
}

/** Whether `address` ends where the parser ends it: outside `<>` its parentheses have to match. */
function isBalanced(address: string): boolean {
  if (address.startsWith("<")) return true;
  let depth = 0;
  for (const [char] of address.matchAll(/\\.|[()]/g)) {
    if (char === "(") depth++;
    else if (char === ")") depth--;
  }
  return depth === 0;
}

/** Whether an address and a title can move between a link and a definition as they are written. */
const isPortable = ({ address, title }: Target) => !!unwrapped(address) && !title.includes("\n");

/** Whether the brackets of `node` can be the label of what is before them, as in `[a][b](c)`. */
const isAfterBracket = (state: EditorState, { from }: SyntaxNode) =>
  state.sliceDoc(Math.max(0, from - 1), from) === "]";

/** A `|` in a table cell needs a backslash that it does not need elsewhere. */
const fits = (link: Link, written: string) => !link.inTable || !written.includes("|");

/** The links and the definitions of a file; of definitions with one label only the first counts. */
function readLinks(state: EditorState, tree: Tree): { links: Link[]; definitions: Map<string, Definition> } {
  const links: Link[] = [];
  const definitions = new Map<string, Definition>();
  const metadata = frontMatterEnd(state);
  /** A footnote or what is no definition, which goes on in the line below. */
  let text: SyntaxNode | null = null;
  tree.iterate({
    mode: OWN_NODES,
    enter: ({ name, node, from }) => {
      if (from <= metadata) return;
      if (name === "Link" || name === "Image") links.push(linkOf(state, node));
      if (name !== "LinkReference") return;
      const own = node.getChild("LinkLabel")!;
      const label = state.sliceDoc(own.from + 1, own.to - 1);
      const definition = { node, label, ...targetOf(state, node, own.to) };
      const continuesText =
        text !== null &&
        node.prevSibling?.from === text.from &&
        state.doc.lineAt(from).number === state.doc.lineAt(text.to).number + 1;
      if (label.startsWith("^") || !isBalanced(definition.address) || continuesText) text = node;
      else if (!definitions.has(normalized(label))) definitions.set(normalized(label), definition);
    },
  });
  return { links, definitions };
}

/** The innermost link or image around the caret. */
function linkAtCaret(links: Link[], head: number): Link | undefined {
  return links.findLast(({ node }) => node.from <= head && head <= node.to);
}

function isConvertible(state: EditorState, link: Link): boolean {
  if (link.node.name !== "Link" || link.label !== null || !link.text.trim() || link.text.startsWith("^")) return false;
  if (isAfterBracket(state, link.node) || !isPortable(link as Target) || !fits(link, link.address! + link.title!))
    return false;
  // Brackets in code are not Markdown.
  let text = link.text;
  for (const code of link.node.getChildren("InlineCode")) text = text.replace(state.sliceDoc(code.from, code.to), "");
  return !/[[\]]/.test(text.replace(/\\./gs, ""));
}

function slug(text: string): string {
  const words = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-");
  return [...words.replace(/^-/, "")].slice(0, MAX_LABEL).join("").replace(/-$/, "");
}

/** Every label in brackets that do not start at one of `known` or an inline link, also where the parser sees no link. */
function labelsInText(state: EditorState, links: Link[], known: number[] = []): Set<string> {
  const skipped = new Set(known);
  for (const link of links) if (link.label === null && !isAfterBracket(state, link.node)) skipped.add(link.textStart);
  const labels = new Set<string>();
  for (const { index, 1: label } of state.doc.toString().matchAll(/\[((?:[^[\]\\]|\\.)+)\]/gs))
    if (!skipped.has(index)) labels.add(normalized(label!));
  return labels;
}

/** A label from the text of `link` or from its host, which no brackets in the file have. */
function newLabel(state: EditorState, link: Link, links: Link[]): string {
  const host = /^(?:[^/?#]*:)?\/\/(?:[^/?#]*@)?([^/?#:]*)/.exec(unwrapped(link.address!))?.[1] ?? "";
  // The preview reads `[\[1\]][1]` as a formula and a link.
  const base = (!/\\[[\]]/.test(link.text) && slug(link.text)) || slug(host) || "ref";
  // Brackets that are only text would become a link to the new definition.
  const taken = labelsInText(state, links);
  if (!taken.has(normalized(base))) return base;
  let n = 1;
  while (taken.has(normalized(`${base}-${n}`))) n++;
  return `${base}-${n}`;
}

/** Adds a definition at the end of the file, or before an unclosed block that would take it in. */
function appendDefinition(state: EditorState, tree: Tree, definitions: Definition[], written: string): ChangeSpec {
  const text = state.doc.toString().trimEnd();
  let last = tree.topNode.lastChild;
  while (last && last.from >= text.length) last = last.prevSibling;
  if (definitions.some(({ node }) => node.from === last?.from)) return { from: text.length, insert: `\n${written}` };
  if (last && /^(FencedCode|HTMLBlock|CommentBlock|ProcessingInstructionBlock)$/.test(last.name)) {
    const { from, number } = state.doc.lineAt(last.from);
    const probe = state.facet(language)!.parser.parse(`${text.slice(from)}\n\n${written}`);
    if (probe.topNode.lastChild?.name !== "LinkReference") {
      const gap = number > 1 && !isBlank(state.doc.line(number - 1).text) ? "\n" : "";
      return { from, insert: `${gap}${written}\n\n` };
    }
  }
  return { from: text.length, insert: `\n\n${written}` };
}

function toReference(state: EditorState, tree: Tree): TransactionSpec | null {
  const { links, definitions } = readLinks(state, tree);
  const link = linkAtCaret(links, state.selection.main.head);
  if (!link || !isConvertible(state, link)) return null;
  const target = link as Target;
  const converted = links.filter((l) => isConvertible(state, l) && sameTarget(l as Target, target));
  const all = [...definitions.values()];
  const existing = all.find((d) => isPortable(d) && sameTarget(d, target) && !/[\n|]/.test(d.label));
  const label = existing?.label ?? newLabel(state, link, links);
  const changes: ChangeSpec[] = converted.map((l) => ({ from: l.textEnd, to: l.node.to, insert: `[${label}]` }));
  if (!existing) {
    const written = `[${label}]: ${target.address}${target.title && ` ${target.title}`}`;
    changes.push(appendDefinition(state, tree, all, written));
  }
  const set = state.changes(changes);
  return { changes: set, selection: { anchor: set.mapPos(link.textEnd, -1) + 1 } };
}

/** Deletes the lines of a definition; null to keep it, where that would change what is around it. */
function removeDefinition({ doc }: EditorState, { node }: Definition): ChangeSpec | null {
  if (node.parent!.parent) return null;
  const first = doc.lineAt(node.from).number;
  const last = doc.lineAt(node.to).number;
  let before = first - 1;
  while (before > 0 && isBlank(doc.line(before).text)) before--;
  let after = last + 1;
  while (after <= doc.lines && isBlank(doc.line(after).text)) after++;
  if (after > doc.lines) return { from: before ? doc.line(before).to : 0, to: doc.line(last).to };

  const previous = node.prevSibling;
  const next = node.nextSibling;
  // Without the definition between them, two lists are one, and an indented block belongs to the list.
  if (/^\s/.test(doc.line(after).text) || (/List$/.test(previous?.name ?? "") && /List$/.test(next?.name ?? "")))
    return null;
  // At the start of a file `---` opens metadata.
  if (before === 0 && doc.line(after).text.startsWith("---")) return null;
  // A paragraph after another definition could be read as its title.
  if (after === last + 1 && previous?.name === "LinkReference" && /^["'(]/.test(doc.line(after).text)) return null;
  const blankBefore = before < first - 1 || before === 0;
  return { from: doc.line(first).from, to: doc.line(blankBefore ? after : last + 1).from };
}

function toInline(state: EditorState, tree: Tree): TransactionSpec | null {
  const { links, definitions } = readLinks(state, tree);
  const link = linkAtCaret(links, state.selection.main.head);
  const definition = link?.label ? definitions.get(link.label) : undefined;
  if (!definition || !isPortable(definition)) return null;
  const address = `(${definition.address}${definition.title && ` ${definition.title}`})`;
  const changes: ChangeSpec[] = [];
  const known = [definition.node.from];
  for (const l of links) {
    if (l.label !== link!.label) continue;
    // `[^1][label]` is a footnote, and parsers disagree on whether `[label][` and `[label](<\>>)` start with a reference.
    const isFootnote = l.text.startsWith("^");
    const isBeforeBracket = l.textEnd === l.node.to && /[[(]/.test(state.sliceDoc(l.textEnd, l.textEnd + 1));
    if (!fits(l, address) || isFootnote || isBeforeBracket || isAfterBracket(state, l.node)) return null;
    changes.push({ from: l.textEnd, to: l.node.to, insert: address });
    known.push(l.textStart, l.textEnd);
  }
  // A footnote can have links that the parser does not see.
  const isUsed = labelsInText(state, links, known).has(link!.label!);
  const removed = isUsed ? null : removeDefinition(state, definition);
  if (removed) changes.push(removed);
  return { changes };
}

const CONVERSIONS = [
  { id: "markdown.toReferenceLink", label: "Convert to reference link", convert: toReference },
  { id: "markdown.toInlineLink", label: "Convert to inline link", convert: toInline },
];

/** Whether the caret is at a link at all, without reading the whole file. */
function isAtLink(state: EditorState): boolean {
  const { head } = state.selection.main;
  const tree = ensureSyntaxTree(state, head, PARSE_MS);
  let found = false;
  tree?.iterate({
    from: head,
    to: head,
    mode: OWN_NODES,
    enter: ({ name }) => {
      found ||= name === "Link" || name === "Image";
    },
  });
  return found;
}

export function markdownReferenceLinkIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty || !isAtLink(state)) return [];
  const change = (now: EditorState, convert: typeof toInline) => {
    // The definition can be anywhere in the file.
    const tree = ensureSyntaxTree(now, now.doc.length, PARSE_MS);
    return tree && convert(now, tree);
  };
  return CONVERSIONS.filter(({ convert }) => change(state, convert)).map(({ id, label, convert }) => ({
    id,
    label: tx(label),
    icon: "bulb",
    run: () => {
      // The document may have changed while the popup waited for the language server.
      const spec = change(view.state, convert);
      if (spec) view.dispatch({ ...spec, userEvent: "input", scrollIntoView: true });
    },
  }));
}
