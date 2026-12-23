/** `.editorconfig`: property names and their values complete. */
import { registerEditorContribution } from "@/editor/api";
import { editorConfigCompletionExtension } from "./completion";

export function activate(): () => void {
  return registerEditorContribution({ id: "editorconfig.completion", extensions: editorConfigCompletionExtension });
}
