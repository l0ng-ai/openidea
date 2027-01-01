/**
 * IDEA's "Split current tag" (⌥↵ in an element's text): `<p>a|b</p>` becomes `<p>a</p><p>b</p>`.
 * For HTML, XML, Vue and Svelte files, from the syntax tree.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";

const XML_LANGUAGES = new Set(["xml", "axaml", "uxml"]);
const LANGUAGES = new Set([...XML_LANGUAGES, "html", "vue", "svelte"]);

/** Attributes that identify one element, so the new one goes without them. */
const XML_ID = /^(id|xml:id|x:Name)\s*=/;
const ID = /^(id|:id|v-bind:id|\[id\]|\[attr\.id\]|\{id\})\s*(=|$)/i;

/** Attributes that two elements in a row can't share: a branch of v-if, a slot, an Angular template reference. */
const UNIQUE: Record<string, RegExp> = {
  html: /^#/,
  vue: /^(v-else(-if)?\s*(=|$)|v-slot|#)/,
  svelte: /^slot\s*=/,
};

const isText = (node: SyntaxNode | null) =>
  !!node && /^(Text|EntityReference|CharacterReference|InvalidEntity)$/.test(node.name);

/** Vue and Angular templates wrap the text between two elements in a `Content` node. */
function ownNodes(element: SyntaxNode): SyntaxNode[] {
  return element
    .getChildren("Content")
    .concat(element)
    .flatMap((parent) => {
      const nodes: SyntaxNode[] = [];
      for (let node = parent.firstChild; node; node = node.nextSibling) nodes.push(node);
      return nodes;
    });
}

/** The tags to insert at `pos`, null where the element can't be split. */
function tagsAt(state: EditorState, pos: number, language: string): string | null {
  const text = syntaxTree(state).resolveInner(pos, 1);
  // An entity can't be cut in two.
  if (!isText(text) || (text.name !== "Text" && text.from < pos)) return null;
  let first = text;
  let last = text;
  while (isText(first.prevSibling)) first = first.prevSibling!;
  while (isText(last.nextSibling)) last = last.nextSibling!;
  if (!/[^ \t\r\n]/.test(state.sliceDoc(first.from, last.to))) return null;

  const element = text.parent?.name === "Content" ? text.parent.parent : text.parent;
  const open = element?.firstChild;
  if (!element || open?.name !== "OpenTag" || element.lastChild?.name !== "CloseTag") return null;
  const tagName = open.getChild("TagName");
  if (!tagName) return null;
  const name = state.sliceDoc(tagName.from, tagName.to);

  const xml = XML_LANGUAGES.has(language);
  // An XML document has one root, and a Vue file has one block of a kind.
  if ((xml || language === "vue") && element.parent?.type.isTop) return null;
  if (!xml) {
    if (/^(html|body|title)$/i.test(name)) return null;
    // The caret may be in a template block or expression that the tags would cut in two.
    const template = (node: SyntaxNode) =>
      /^(Block|Brace|ProcessingInst)$/.test(node.name) ||
      (isText(node) && /[{}]|<%|%>/.test(state.sliceDoc(node.from, node.to)));
    if (ownNodes(element).some(template)) return null;
  }

  const attributes = open.getChildren("Attribute").map((a) => state.sliceDoc(a.from, a.to));
  if (attributes.some((a) => UNIQUE[language]?.test(a))) return null;
  const copied = attributes.filter((a) => !(xml ? XML_ID : ID).test(a));
  return `</${name}><${[name, ...copied].join(" ")}>`;
}

export function splitTagIntentions(view: EditorView, language: string): ContributedIntention[] {
  const tags = (): string | null => {
    const { state } = view;
    if (state.readOnly || state.selection.ranges.length > 1 || !state.selection.main.empty) return null;
    return tagsAt(state, state.selection.main.head, language);
  };
  if (!tags()) return [];
  return [
    {
      id: "splitTag",
      label: tx("Split current tag"),
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const insert = tags();
        if (insert) view.dispatch(view.state.replaceSelection(insert), { userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}

export const splitTag = (language: string): Extension =>
  LANGUAGES.has(language) ? intentionProviders.of((view) => splitTagIntentions(view, language)) : [];
