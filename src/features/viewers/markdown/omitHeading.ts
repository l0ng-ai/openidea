/** IDEA's "Omit heading from table of contents": a comment that keeps a Markdown heading out of the generated table. */
import { ensureSyntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";

const PARSE_BUDGET_MS = 50;

/**
 * Whether the caret is on a heading that the table lists, by the editor's syntax tree: lexing the document as
 * the table does is too slow for each stop of the caret. The tree takes a formula for Markdown.
 */
function onListedHeading(state: EditorState, frontMatterLines: number, isMarker: (html: string) => boolean): boolean {
  const line = state.doc.lineAt(state.selection.main.head);
  if (line.number <= frontMatterLines) return false;
  const start = line.from + /^\s*/.exec(line.text)![0].length;
  let node: SyntaxNode | undefined | null = ensureSyntaxTree(state, line.to, PARSE_BUDGET_MS)?.resolve(start, 1);
  while (node?.parent?.parent) node = node.parent;
  if (!node || !/^(?:ATX|Setext)Heading\d$/.test(node.name)) return false;
  const textOf = ({ from, to }: SyntaxNode) => state.sliceDoc(from, to);
  const above = node.prevSibling;
  return !(
    node.getChildren("Comment").some((comment) => isMarker(textOf(comment))) ||
    (above && /^(?:Comment|HTML)Block$/.test(above.name) && isMarker(textOf(above)))
  );
}

export async function omitHeadingIntentions(view: EditorView, signal: AbortSignal): Promise<ContributedIntention[]> {
  const { state } = view;
  if (state.readOnly) return [];
  const [{ headingToOmit, leavesOut }, { frontMatter }] = await Promise.all([
    import("./tableOfContents"),
    import("./render"),
  ]);
  if (signal.aborted || view.state.doc !== state.doc) return [];
  if (!onListedHeading(state, frontMatter(state.doc.toString())?.lines ?? 0, leavesOut)) return [];
  const run = () => {
    // The document may have changed while the popup was open.
    if (view.state.readOnly || view.state.doc !== state.doc) return;
    const line = headingToOmit(state.doc, state.selection.main.head);
    if (line === null) return;
    const changes = state.changes({ from: state.doc.line(line + 1).from, insert: "<!-- omit from toc -->\n" });
    view.dispatch({ changes, selection: view.state.selection.map(changes, 1), userEvent: "input" });
  };
  return [{ id: "markdown.omitHeadingFromToc", label: tx`Omit heading from table of contents`, run }];
}
