/**
 * Jinja2: template names in tags and rendering calls, imported macros and template locals complete;
 * the first two navigate.
 */
import { registerEditorContribution, registerNavigationProvider } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { onIndexListChanged } from "@/platform/indexState";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { macroCompletionExtension, macroNavigation } from "./macros";
import {
  forgetTemplates,
  isTemplateFilesChange,
  isTemplateRootSource,
  isTemplateSource,
  templateCompletionExtension,
  templateNavigation,
} from "./templates";
import { jinjaTemplateInspectionExtension } from "./templateInspections";
import { variableCompletionExtension } from "./variables";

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
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || !isTemplateSource(doc.language) || doc.language === "python") return null;
      return macroNavigation(doc.language, doc.path, view.state.doc.toString(), offset);
    }),
    registerEditorContribution({ id: "jinja.templateNames", extensions: templateCompletionExtension }),
    registerEditorContribution({ id: "jinja.macros", extensions: macroCompletionExtension }),
    registerEditorContribution({ id: "jinja.templateInspections", extensions: jinjaTemplateInspectionExtension }),
    onIdeEvent("fsChanged", (e) => {
      if (
        [...e.created, ...e.removed].some((p) => isTemplateFilesChange(String(p))) ||
        e.modified.some((p) => isTemplateRootSource(String(p)))
      )
        forgetTemplates();
    }),
    onIndexListChanged(forgetTemplates),
    useProject.subscribe((s, prev) => s.project?.root !== prev.project?.root && forgetTemplates()),
    registerEditorContribution({ id: "jinja.variables", extensions: variableCompletionExtension }),
  ];
  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
