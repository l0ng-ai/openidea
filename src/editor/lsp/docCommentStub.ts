/**
 * Smart Keys › Insert documentation comment stub, for C#: typing the third `/` of `///` asks the
 * language server for the XML stub of the declaration below (Roslyn; other servers have no such
 * request and the `///` stays as typed). One undo removes the stub. Enter stays with the editor
 * (`enterAfterDocLineComment`), so the server is never asked about it.
 */
import { isolateHistory } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { commands } from "@/platform/ipc";
import { editorPrefs } from "@/platform/editorSettings";
import { docOf, lspRequest } from "./lsp";
import { offsetToPos, rangeToOffsets } from "./positions";

async function insertStub(view: EditorView) {
  const doc = docOf(view);
  if (!doc) return;
  const { state } = view;
  const head = state.selection.main.head;
  const insertSpaces = !state.facet(indentUnit).startsWith("\t");
  // After every update listener has run: one of them sends the typed `/` to the backend, and the
  // request below only waits for edits already on their way.
  await Promise.resolve();
  // No server, or one without the request: nothing to add.
  const edit = await lspRequest(() =>
    commands.lspDocCommentStub(doc.doc, offsetToPos(state.doc, head), state.tabSize, insertSpaces),
  ).catch(() => null);
  // Typed on, or moved away, while the server answered.
  if (!edit || view.state.doc !== state.doc || view.state.selection.main.head !== head) return;
  const { from, to } = rangeToOffsets(state.doc, edit.range);
  const snippet = edit.new_text.replace(/\r\n/g, "\n");
  const caret = snippet.indexOf("$0");
  view.dispatch({
    changes: { from, to, insert: snippet.replace("$0", "") },
    selection: caret < 0 ? undefined : { anchor: from + caret },
    annotations: isolateHistory.of("full"),
    userEvent: "input",
    scrollIntoView: true,
  });
}

export const docCommentStubExtension = EditorView.updateListener.of((u) => {
  if (!u.docChanged || !u.transactions.some((tr) => tr.isUserEvent("input.type"))) return;
  const { state } = u;
  if (state.readOnly || state.selection.ranges.length !== 1 || !state.selection.main.empty) return;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  if (!/^[ \t]*\/\/\/$/.test(state.sliceDoc(line.from, head)) || state.sliceDoc(head, line.to).trim()) return;
  if (editorPrefs().smartKeys.insertDocStub) void insertStub(u.view);
});
