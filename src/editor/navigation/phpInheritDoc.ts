/**
 * Go to Declaration on `{@inheritDoc}` in a PHPDoc comment: the super method the documented method
 * overrides, whose comment is inherited. PHP language servers answer nothing there.
 */
import { syntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { CONTRIBUTED_DEFINITION, type ContributedDefinition, type EditorDocContext } from "@/editor/api";
import type { OutlineItem, Pos } from "@/platform/ipc";
import { memberAt, type CaretMember } from "./structureNav";

const TAG = /@inheritdoc\b/gi;

/** The `@inheritDoc` tag at `pos` and the end of its PHPDoc comment. */
export function inheritDocAt(state: EditorState, pos: number): { from: number; to: number; commentEnd: number } | null {
  const line = state.doc.lineAt(pos);
  for (const m of line.text.matchAll(TAG)) {
    const from = line.from + m.index;
    const to = from + m[0].length;
    if (pos < from || pos > to) continue;
    const node = syntaxTree(state).resolveInner(from + 1, -1);
    if (node.name !== "BlockComment" || state.sliceDoc(node.from, node.from + 3) !== "/**") return null;
    return { from, to, commentEnd: node.to };
  }
  return null;
}

/** The method or type which a comment that ends at `end` documents: the declaration that follows it. */
export function documentedMember(outline: readonly OutlineItem[], end: Pos): CaretMember | null {
  let next: OutlineItem | null = null;
  const visit = (items: readonly OutlineItem[]) => {
    for (const item of items) {
      const { start } = item.selection_range;
      const after = start.line > end.line || (start.line === end.line && start.col >= end.col);
      if (after && (!next || isBefore(start, next.selection_range.start))) next = item;
      visit(item.children);
    }
  };
  visit(outline);
  if (!next) return null;
  const member = memberAt(outline, (next as OutlineItem).selection_range.start);
  // A property or constant inherits no method's comment.
  return (member.method ?? member.type) === next ? member : null;
}

const isBefore = (a: Pos, b: Pos) => a.line < b.line || (a.line === b.line && a.col < b.col);

/** `open` goes to the super of the declaration after the comment that ends at `commentEnd`. */
export function phpInheritDocNavigation(
  { language }: EditorDocContext,
  open: (view: EditorView, commentEnd: number, superseded?: () => boolean) => Promise<void>,
): Extension {
  if (language !== "php") return [];
  const definition: ContributedDefinition = async (view, pos, superseded) => {
    const tag = inheritDocAt(view.state, pos);
    if (!tag) return false;
    await open(view, tag.commentEnd, superseded);
    return true;
  };
  definition.canHandle = (state, pos) => !!inheritDocAt(state, pos);
  definition.referenceAt = inheritDocAt;
  const provider = [{ [CONTRIBUTED_DEFINITION]: definition }];
  return EditorState.languageData.of((state, pos) => (inheritDocAt(state, pos) ? provider : []));
}
