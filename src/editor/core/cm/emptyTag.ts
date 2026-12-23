/**
 * IDEA's "Collapse empty tag" (⌥↵ in an element without content): `<a></a>` becomes `<a/>`.
 * For XML, JSX, and the components of Vue, Svelte and Astro files, from the syntax tree.
 * HTML has no self-closing elements, so its tags are left alone.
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
  if (!/^(JSX)?EndTag$/.test(tag.lastChild?.name ?? "")) return null;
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

export function emptyTagIntentions(view: EditorView, language: string): ContributedIntention[] {
  const change = (): ChangeSpec | null => {
    const { state } = view;
    if (state.readOnly || !state.selection.main.empty) return null;
    const pos = state.selection.main.head;
    return collapse(state, elementAt(state, pos, 1), language) ?? collapse(state, elementAt(state, pos, -1), language);
  };
  if (!change()) return [];
  return [
    {
      id: "emptyTag.collapse",
      label: tx("Collapse empty tag"),
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = change();
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}

export const emptyTag = (language: string): Extension =>
  intentionProviders.of((view) => emptyTagIntentions(view, language));
