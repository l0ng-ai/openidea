/** `.editorconfig`: property names and their values complete, and lines that do nothing are reported. */
import { registerEditorContribution } from "@/editor/api";
import { editorConfigCompletionExtension } from "./completion";
import { editorConfigInspectionsExtension } from "./inspections";

export function activate(): () => void {
  const off = [
    registerEditorContribution({ id: "editorconfig.completion", extensions: editorConfigCompletionExtension }),
    registerEditorContribution({ id: "editorconfig.inspections", extensions: editorConfigInspectionsExtension }),
  ];
  return () => off.forEach((dispose) => dispose());
}
