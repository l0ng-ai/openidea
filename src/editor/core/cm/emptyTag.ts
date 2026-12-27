/**
 * IDEA's "Collapse empty tag" (⌥↵ in an element without content), `<a></a>` to `<a/>`, and
 * "Expand tag" (⌥↵ on a self-closing tag), `<a/>` to `<a></a>`, from the syntax tree.
 * HTML has no self-closing elements, so its tags are only expanded; XML, JSX, and the
 * components of Vue, Svelte and Astro files have both.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  collapseEmptyTag,
  collapseEmptyTagChange,
  COMPONENT_NAMES,
  rawEmptyElements,
  tagName,
  XML_LANGUAGES,
} from "./emptyTagCollapse";

/** The HTML elements that have no closing tag. */
const VOID_ELEMENTS = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;

/** The innermost element around `side` of `pos`; statements inside an attribute's value are not part of it. */
function elementAt(state: EditorState, pos: number, side: 1 | -1): SyntaxNode | null {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
  while (node && !/^(JSX)?Element$/.test(node.name)) {
    if (node.name === "Block") return null;
    node = node.parent;
  }
  return node;
}

/** A collapse from raw XML text, for an element with an unquoted attribute value the parser rejects. */
function rawCollapseAt(state: EditorState, pos: number): ChangeSpec | null {
  const empty = rawEmptyElements(state.doc.toString());
  const tag =
    empty.find((element) => element.from === pos) ?? empty.find((element) => element.from <= pos && pos <= element.to);
  return tag ? collapseEmptyTagChange(state, tag.from, tag.endFrom, tag.to, "xml") : null;
}

function collapseAt(state: EditorState, element: SyntaxNode | null, language: string, pos: number): ChangeSpec | null {
  return collapseEmptyTag(state, element, language) ?? (XML_LANGUAGES.has(language) ? rawCollapseAt(state, pos) : null);
}

/** `<div/>text</div>` in HTML has its closing tag, unless that one belongs to an open element of the same name. */
function hasClosingTag(doc: Text, element: SyntaxNode, name: string): boolean {
  if (element.lastChild!.name !== "CloseTag") return false;
  for (let outer = element.parent; outer; outer = outer.parent) {
    const open = outer.name === "Element" ? outer.firstChild! : null;
    if (open?.name === "OpenTag" && outer.lastChild!.name !== "CloseTag" && tagName(doc, open) === name) return false;
  }
  return true;
}

export interface TagExpansion {
  from: number;
  to: number;
  insert: string;
}

/**
 * The change replacing a self-closing `element`'s `/>` with `></name>`, or null when the
 * element is not a complete self-closing tag, is a void HTML element or has its closing
 * tag. Shared by the Expand tag context action and the HTML "Empty tag" inspection.
 */
export function expandTagChange(doc: Text, element: SyntaxNode | null, language: string): TagExpansion | null {
  const tag = element?.firstChild;
  const nameNode = tag?.firstChild?.nextSibling;
  if (!element || !tag || !nameNode || !/^(JSX)?(Open|SelfClosing)Tag$/.test(tag.name)) return null;
  const name = tagName(doc, tag);
  const end = tag.lastChild;
  if (!end) return null;
  const { from, to } = end;
  if (name === null || doc.sliceString(from, to) !== "/>" || hasClosingTag(doc, element, name)) return null;
  // A comment before the name, or a name that goes on with an expression as Razor's `<h@level />`.
  if (/Comment$/.test(nameNode.name) || !/[\s/]/.test(doc.sliceString(nameNode.to, nameNode.to + 1))) return null;
  // `<Link/>` is a component where names are case-sensitive, and a void element in HTML.
  const caseSensitive = tag.name.startsWith("JSX") || language in COMPONENT_NAMES;
  if (!XML_LANGUAGES.has(language) && VOID_ELEMENTS.test(caseSensitive ? name : name.toLowerCase())) return null;

  const line = doc.lineAt(from);
  const before = line.text.slice(0, from - line.from);
  // The space of `<Foo />` goes; the indentation of a `/>` on its own line stays.
  const spaces = before.trim() ? before.length - before.trimEnd().length : 0;
  return { from: from - spaces, to, insert: `></${name}>` };
}

function expand(state: EditorState, element: SyntaxNode | null, language: string, pos: number): ChangeSpec | null {
  // The element of an HTML `<div/>` goes on after the tag.
  const tag = element?.firstChild;
  if (!element || !tag || pos > tag.to) return null;
  return expandTagChange(state.doc, element, language);
}

export function emptyTagIntentions(view: EditorView, language: string): ContributedIntention[] {
  const intention = (
    id: string,
    label: string,
    changeOf: (state: EditorState, element: SyntaxNode | null, language: string, pos: number) => ChangeSpec | null,
  ): ContributedIntention[] => {
    const change = (): ChangeSpec | null => {
      const { state } = view;
      if (state.readOnly || !state.selection.main.empty) return null;
      const pos = state.selection.main.head;
      const at = (side: 1 | -1) => changeOf(state, elementAt(state, pos, side), language, pos);
      return at(1) ?? at(-1);
    };
    if (!change()) return [];
    const run = () => {
      // The document may have changed while the popup waited for the language server.
      const changes = change();
      if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
    };
    return [{ id, label, icon: "bulb", run }];
  };
  return [
    ...intention("emptyTag.collapse", tx("Collapse empty tag"), collapseAt),
    ...intention("emptyTag.expand", tx("Expand tag"), expand),
  ];
}

export const emptyTag = (language: string): Extension =>
  intentionProviders.of((view) => emptyTagIntentions(view, language));
