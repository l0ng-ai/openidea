/** Generate (⌘N) in a Markdown file: a table of contents, as in IDEA. */
import type { EditorView } from "@codemirror/view";
import { showHint } from "@/editor/lsp/hint";
import type { GenerateEntry } from "@/editor/lsp/semantic/languages";
import { tx } from "@/platform/i18n";

async function generateTableOfContents(view: EditorView) {
  const { tableOfContentsChange } = await import("./tableOfContents");
  const changes = tableOfContentsChange(view.state.doc, view.state.selection.main.head);
  if (!changes) showHint(view, tx`No headings for a table of contents`);
  else if (changes.length) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
}

export function markdownGenerateEntries(view: EditorView): GenerateEntry[] {
  if (view.state.readOnly) return [];
  const update = /^<!-- TOC -->[ \t]*$/m.test(view.state.doc.toString());
  return [
    {
      id: "markdown.tableOfContents",
      label: update ? "Update Table of Contents" : "Table of Contents",
      icon: "md-bullet-list",
      run: () => generateTableOfContents(view),
    },
  ];
}
