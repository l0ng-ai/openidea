/**
 * IDEA's "Collapse empty tag" (⌥↵ in an element without content), `<a></a>` to `<a/>`, and
 * "Expand tag" (⌥↵ on a self-closing tag), `<a/>` to `<a></a>`, from the syntax tree.
 * HTML has no self-closing elements, so its tags are only expanded; XML, JSX, and the
 * components of Vue, Svelte and Astro files have both.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";

const XML_LANGUAGES = new Set(["xml", "axaml", "uxml"]);

/** The tag names that are components rather than HTML elements. */
const COMPONENT_NAMES: Record<string, RegExp> = {
  vue: /^[A-Z]|[.-]/,
  svelte: /^[A-Z]|\./,
  astro: /^[A-Z]|\./,
};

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

/** The text of a complete tag's name, null for a fragment or a tag without its `>`. */
function tagName(state: EditorState, tag: SyntaxNode): string | null {
  if (!/EndTag$/.test(tag.lastChild?.name ?? "")) return null;
  const name = tag.firstChild?.nextSibling;
  return name && name !== tag.lastChild ? state.sliceDoc(name.from, name.to) : null;
}

function collapse(state: EditorState, element: SyntaxNode | null, language: string): ChangeSpec | null {
  const open = element?.firstChild;
  const close = element?.lastChild;
  if (!open || !close || !/^(JSX)?OpenTag$/.test(open.name) || !/^(JSX)?CloseTag$/.test(close.name)) return null;
  const name = tagName(state, open);
  if (name === null || name !== tagName(state, close)) return null;
  // A comment in the closing tag would be lost.
  if (close.firstChild!.nextSibling!.nextSibling?.name !== close.lastChild!.name) return null;
  const xml = XML_LANGUAGES.has(language);
  if (!xml && open.name !== "JSXOpenTag" && !COMPONENT_NAMES[language]?.test(name)) return null;
  // XML keeps all whitespace; JSX and component templates drop it when it has a line break.
  const body = state.sliceDoc(open.to, close.from);
  if (body && (xml || !/^[ \t\r\n]*$/.test(body) || !body.includes("\n"))) return null;

  const from = open.lastChild!.from;
  const spaced = /\s/.test(state.sliceDoc(from - 1, from));
  return { from, to: close.to, insert: xml || spaced ? "/>" : " />" };
}

/** `<div/>text</div>` in HTML has its closing tag, unless that one belongs to an open element of the same name. */
function hasClosingTag(state: EditorState, element: SyntaxNode, name: string): boolean {
  if (element.lastChild!.name !== "CloseTag") return false;
  for (let outer = element.parent; outer; outer = outer.parent) {
    const open = outer.name === "Element" ? outer.firstChild! : null;
    if (open?.name === "OpenTag" && outer.lastChild!.name !== "CloseTag" && tagName(state, open) === name) return false;
  }
  return true;
}

function expand(state: EditorState, element: SyntaxNode | null, language: string, pos: number): ChangeSpec | null {
  const tag = element?.firstChild;
  const nameNode = tag?.firstChild?.nextSibling;
  // The element of an HTML `<div/>` goes on after the tag.
  if (!element || !nameNode || pos > tag.to || !/^(JSX)?(Open|SelfClosing)Tag$/.test(tag.name)) return null;
  const name = tagName(state, tag);
  const { from, to } = tag.lastChild!;
  if (name === null || state.sliceDoc(from, to) !== "/>" || hasClosingTag(state, element, name)) return null;
  // A comment before the name, or a name that goes on with an expression as Razor's `<h@level />`.
  if (/Comment$/.test(nameNode.name) || !/[\s/]/.test(state.sliceDoc(nameNode.to, nameNode.to + 1))) return null;
  // `<Link/>` is a component where names are case-sensitive, and a void element in HTML.
  const caseSensitive = tag.name.startsWith("JSX") || language in COMPONENT_NAMES;
  if (!XML_LANGUAGES.has(language) && VOID_ELEMENTS.test(caseSensitive ? name : name.toLowerCase())) return null;

  const line = state.doc.lineAt(from);
  const before = line.text.slice(0, from - line.from);
  // The space of `<Foo />` goes; the indentation of a `/>` on its own line stays.
  const spaces = before.trim() ? before.length - before.trimEnd().length : 0;
  return { from: from - spaces, to, insert: `></${name}>` };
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
    ...intention("emptyTag.collapse", tx("Collapse empty tag"), collapse),
    ...intention("emptyTag.expand", tx("Expand tag"), expand),
  ];
}

export const emptyTag = (language: string): Extension =>
  intentionProviders.of((view) => emptyTagIntentions(view, language));
