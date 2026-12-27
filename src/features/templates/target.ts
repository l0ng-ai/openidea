/** The editor a template action runs in. */
import { Facet } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { activeEditor, focusedDiffPane, type EditorDocContext } from "@/editor/api";
import { getContext } from "@/platform/context";
import { docOf } from "@/editor/lsp/lsp";

export interface TemplateDocInfo {
  path: string;
  language: string;
}

/** The view a template action runs in: the focused editable diff pane, else the active editor. */
export function templateTarget(): { view: EditorView; ctx: EditorDocContext } | null {
  const context = getContext();
  if (context.diffEditorFocus || context.embeddedEditorFocus) {
    const view = focusedDiffPane(true);
    if (!view) return null;
    const info = view.state.facet(templateDoc);
    return {
      view,
      ctx: docOf(view) ?? { doc: -1, path: info.path, language: info.language, uiMode: null, readOnly: false },
    };
  }
  const editor = activeEditor();
  return editor ? { view: editor.view, ctx: editor.ctx } : null;
}

/** Document path / language for template contexts. */
export const templateDoc = Facet.define<TemplateDocInfo, TemplateDocInfo>({
  combine: (v) => v[v.length - 1] ?? { path: "", language: "plaintext" },
});
