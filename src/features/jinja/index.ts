/** Jinja2: template names in tags and rendering calls complete and navigate. */
import { registerEditorContribution, registerNavigationProvider } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { onIndexListChanged } from "@/platform/indexState";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { forgetTemplates, isTemplateSource, templateCompletionExtension, templateNavigation } from "./templates";
import { jinjaTemplateInspectionExtension } from "./templateInspections";

export function activate(): () => void {
  const disposers = [
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || !isTemplateSource(doc.language)) return null;
      // The lines before count: a tag or call may open above its string.
      const line = view.state.doc.lineAt(offset);
      const base = Math.max(0, line.from - 400);
      const text = view.state.doc.sliceString(base, line.to);
      const match = await templateNavigation(doc.language, doc.path, text, offset - base);
      return match && { ...match, from: base + match.from, to: base + match.to };
    }),
    registerEditorContribution({ id: "jinja.templateNames", extensions: templateCompletionExtension }),
    registerEditorContribution({ id: "jinja.templateInspections", extensions: jinjaTemplateInspectionExtension }),
    onIdeEvent("fsChanged", (e) => {
      if ([...e.created, ...e.removed].some((p) => /[\\/]templates([\\/]|$)/.test(String(p)))) forgetTemplates();
    }),
    onIndexListChanged(forgetTemplates),
    useProject.subscribe((s, prev) => s.project?.root !== prev.project?.root && forgetTemplates()),
  ];
  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
