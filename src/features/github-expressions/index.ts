/**
 * Expressions (`${{ … }}`, `if:`) in GitHub workflows and action files, which the YAML language
 * server knows only as text: contexts, their properties and functions complete, and Go to
 * Declaration goes to what the file itself declares.
 */
import { EditorState, type Extension } from "@codemirror/state";
import {
  CONTRIBUTED_DEFINITION,
  offsetsToRange,
  registerEditorContribution,
  revealRange,
  type ContributedDefinition,
  type EditorDocContext,
} from "@/editor/api";
import { expressionCompletion } from "./completion";
import { declarationAt } from "./declaration";

const WORKFLOW = /\/\.github\/workflows\/[^/]+\.ya?ml$/;
const ACTION = /\/action\.ya?ml$/;

export function expressionsExtension({ path, virtual, large }: EditorDocContext): Extension {
  const action = ACTION.test(path) && !WORKFLOW.test(path);
  if (virtual || large || !(action || WORKFLOW.test(path))) return [];
  const completion = expressionCompletion(path, action);
  const definition: ContributedDefinition = (view, pos) => {
    const found = declarationAt(view.state, pos, action);
    if (!found) return false;
    void revealRange(path, offsetsToRange(view.state.doc, found.target.from, found.target.to));
    return true;
  };
  definition.canHandle = (state, pos) => !!declarationAt(state, pos, action);
  definition.referenceAt = (state, pos) => declarationAt(state, pos, action)?.reference ?? null;
  return EditorState.languageData.of(() => [{ openideaCompletion: completion, [CONTRIBUTED_DEFINITION]: definition }]);
}

export const activate = () =>
  registerEditorContribution({ id: "github-expressions", extensions: expressionsExtension });
