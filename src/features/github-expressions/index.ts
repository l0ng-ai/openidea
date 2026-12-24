/**
 * Expressions (`${{ … }}`, `if:`) in GitHub workflows and action files, which the YAML language
 * server knows only as text: contexts, their properties and functions complete.
 */
import { EditorState, type Extension } from "@codemirror/state";
import { registerEditorContribution, type EditorDocContext } from "@/editor/api";
import { expressionCompletion } from "./completion";

const WORKFLOW = /\/\.github\/workflows\/[^/]+\.ya?ml$/;
const ACTION = /\/action\.ya?ml$/;

export function expressionsExtension({ path, virtual, large }: EditorDocContext): Extension {
  const action = ACTION.test(path) && !WORKFLOW.test(path);
  if (virtual || large || !(action || WORKFLOW.test(path))) return [];
  const completion = expressionCompletion(path, action);
  return EditorState.languageData.of(() => [{ openideaCompletion: completion }]);
}

export const activate = () =>
  registerEditorContribution({ id: "github-expressions", extensions: expressionsExtension });
