/** Tools › XML Actions. */
import { isolateHistory } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { activeEditor } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { notifications } from "@/workbench/contributions";
import { documentType, parseXml } from "./dtd";

function generateDtd(view: EditorView) {
  const { state } = view;
  const source = state.doc.toString();
  const doc = parseXml(source);
  if (!doc || doc.doctype) {
    notifications().notify({
      level: "warning",
      title: "Cannot generate a DTD",
      body: doc ? "The file already has a DOCTYPE." : "The file is not well-formed XML. Fix its errors first.",
      key: "generate-dtd",
    });
    return;
  }
  const { lineBreak } = state;
  const dtd = documentType(doc, state.facet(indentUnit), lineBreak);
  // Nothing may stand before the XML declaration.
  const at = /^<\?xml\s[^]*?\?>/.exec(source)?.[0].length ?? 0;
  const before = at ? lineBreak : "";
  const after = at && /^[ \t]*[\r\n]/.test(source.slice(at)) ? "" : lineBreak;
  view.dispatch({
    changes: { from: at, insert: before + dtd + after },
    selection: { anchor: at + (at ? 1 : 0) },
    scrollIntoView: true,
    userEvent: "input",
    annotations: isolateHistory.of("full"),
  });
  view.focus();
}

export function activate(): () => void {
  return registerActions([
    {
      id: "xml.generateDtd",
      title: "Generate DTD from XML File",
      category: "Tools",
      when: "textEditorActive && !editorReadOnly && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus && editorLangId == xml",
      keywords: ["doctype", "schema", "document type definition"],
      run: () => {
        const view = activeEditor()?.view;
        if (view) generateDtd(view);
      },
    },
  ]);
}
