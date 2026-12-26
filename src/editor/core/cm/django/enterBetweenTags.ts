/**
 * Enter between a Django block tag and its end tag, as PyCharm's
 * `EnterBetweenDjangoTagsHandler`: `{% if a %}<caret>{% endif %}` gets an
 * indented line between the tags, as do tags with only spaces or `{# #}`
 * comments between them on that line. The pair is read from the template
 * layer, so middle tags (`else`, `elif`, `empty`, `plural`), text, newlines,
 * `comment`/`verbatim` blocks and a missing end tag leave Enter alone.
 */
import { indentUnit, syntaxTree } from "@codemirror/language";
import { EditorSelection, Prec, Text, type EditorState, type Extension } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { editorPrefs } from "@/platform/editorSettings";
import { nextLiveSnippetField } from "../linkedSnippet";
import { BLOCK_TAGS } from "./tokens";

const tagNameOf = (state: EditorState, tag: SyntaxNode): string | null => {
  const name = tag.getChild("TagName");
  return name ? state.sliceDoc(name.from, name.to) : null;
};

/** A `Text` of whitespace only, or a `{# … #}` comment: what may sit between the two tags. */
function isGapNode(state: EditorState, node: SyntaxNode): boolean {
  if (node.name == "Comment") return true;
  return node.name == "Text" && !/\S/.test(state.sliceDoc(node.from, node.to));
}

function skipGapBefore(state: EditorState, node: SyntaxNode | null): SyntaxNode | null {
  while (node && isGapNode(state, node)) node = node.prevSibling;
  return node;
}

function skipGapAfter(state: EditorState, node: SyntaxNode | null): SyntaxNode | null {
  while (node && isGapNode(state, node)) node = node.nextSibling;
  return node;
}

/** Whether only whitespace and comments, with no line break, sit between the two sibling tags. */
function onlyGapsBetween(state: EditorState, left: SyntaxNode, right: SyntaxNode): boolean {
  if (/[\r\n]/.test(state.sliceDoc(left.to, right.from))) return false;
  let pos = left.to;
  for (let child = left.nextSibling; child && child.from < right.from; child = child.nextSibling) {
    if (child.to > right.from || !isGapNode(state, child)) return false;
    if (/\S/.test(state.sliceDoc(pos, child.from))) return false;
    pos = child.to;
  }
  return !/\S/.test(state.sliceDoc(pos, right.from));
}

/** The start of the opening tag when `left` and `right` are a block's opening and closing tags. */
function matchingPair(state: EditorState, left: SyntaxNode, right: SyntaxNode): number | null {
  const openName = tagNameOf(state, left);
  const closeName = tagNameOf(state, right);
  if (!openName || !closeName || left.to == left.from || right.to == right.from) return null;
  if (left.name == "OpenTag" && right.name == "EndTag") {
    return BLOCK_TAGS.has(openName) && closeName == `end${openName}` ? left.from : null;
  }
  // A custom block tag is standalone in the grammar: its opening and end tags are `Tag` siblings.
  if (left.name == "Tag" && right.name == "Tag") {
    return !openName.startsWith("end") && closeName == `end${openName}` ? left.from : null;
  }
  return null;
}

/** The start of the opening tag of the matching block pair around `pos`, if any. */
function blockPairAt(state: EditorState, pos: number): number | null {
  const node = syntaxTree(state).resolve(pos, -1);
  for (let parent: SyntaxNode | null = node; parent; parent = parent.parent) {
    if (parent.name == "CommentElement" || parent.name == "VerbatimElement") return null;
  }
  let container: SyntaxNode | null = node;
  while (container && container.name != "Template" && container.name != "Element") container = container.parent;
  if (!container) return null;
  const before = container.childBefore(pos);
  const after = container.childAfter(pos);
  let left: SyntaxNode | null;
  let right: SyntaxNode | null;
  if (before && after && before.from == after.from && before.to == after.to) {
    // The caret is inside a whitespace or comment node between the tags.
    if (!isGapNode(state, before)) return null;
    left = skipGapBefore(state, before.prevSibling);
    right = skipGapAfter(state, after.nextSibling);
  } else {
    left = skipGapBefore(state, before);
    right = skipGapAfter(state, after);
  }
  if (!left || !right || left.to > pos || pos > right.from) return null;
  if (!onlyGapsBetween(state, left, right)) return null;
  return matchingPair(state, left, right);
}

/** Enter between a block's opening tag and its end tag puts the caret on an indented line of its own. */
const enterBetweenTags = (view: EditorView): boolean => {
  const { state } = view;
  const { main, ranges } = state.selection;
  // Smart indent off keeps Enter's plain line break, as in Svelte and Go template blocks.
  if (state.readOnly || ranges.length > 1 || !main.empty || !editorPrefs().smartKeys.smartIndent) return false;
  const pos = main.head;
  const openFrom = blockPairAt(state, pos);
  if (openFrom === null) return false;
  // In a live template Enter goes to the next field.
  if (nextLiveSnippetField(view)) return true;
  const indent = /^[ \t]*/.exec(state.doc.lineAt(openFrom).text)![0];
  const inner = indent + state.facet(indentUnit);
  view.dispatch({
    changes: { from: pos, insert: Text.of(["", inner, indent]) },
    selection: EditorSelection.cursor(pos + 1 + inner.length),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
};

export const djangoEnterBetweenTags: Extension = Prec.high(keymap.of([{ key: "Enter", run: enterBetweenTags }]));
