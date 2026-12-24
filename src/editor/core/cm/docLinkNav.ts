/** Navigation for the `{@link}` names of a rendered doc comment, which `docRender.ts` marks with their target. */
import type { EditorView } from "@codemirror/view";

const NAME = /[\p{L}_$][\p{L}\p{N}_$]*/gu;

/**
 * Where a doc comment's source writes the name `target` ends with (`bar` of `Foo#bar(int)`), in
 * its first link tag to `target`: links to the same target lead to the same place. Null when
 * there is no such tag or name.
 */
export function docLinkOffset(comment: string, target: string): number | null {
  const reference = target.replace(/[(<].*$/su, "");
  const name = [...reference.matchAll(NAME)].at(-1);
  if (!name) return null;
  // Between the tag and its target: spaces, or a line break with the next line's `*` or `///`.
  for (const tag of comment.matchAll(/\{@link(?:plain)?(?:\s+(?:\*|\/\/[/!])?)+/gu)) {
    const from = tag.index + tag[0].length;
    if (comment.startsWith(target, from) && /[\s|}]/u.test(comment[from + target.length] ?? ""))
      return from + name.index;
  }
  return null;
}

/**
 * Goes to the declaration `target` names in the rendered `comment`, whose widget starts at
 * `start`, as the go to declaration gesture does on the name in the comment's source.
 */
export async function openRenderedDocLink(view: EditorView, start: number, comment: string, target: string) {
  const offset = docLinkOffset(comment, target);
  // The widget takes whole lines: the comment itself follows its indent.
  const from = view.state.sliceDoc(start).indexOf(comment);
  if (offset === null || from < 0) return;
  const { gotoTargets } = await import("@/editor/lsp/navigation");
  await gotoTargets(view, "definition", start + from + offset);
}
