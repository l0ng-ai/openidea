/**
 * Job and stage names in GitLab CI/CD configurations, which the YAML language server knows only as
 * text: they complete, and Go to Declaration (⌘-click, ⌘B) goes to the job or to its line in `stages:`.
 */
import {
  insertCompletionText,
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  CONTRIBUTED_DEFINITION,
  offsetsToRange,
  registerEditorContribution,
  revealRange,
  type ContributedDefinition,
  type EditorDocContext,
} from "@/editor/api";
import { nameCompletion, referenceAt, targetAt, yamlScalar, type Source } from "./pipeline";

/** `.gitlab-ci.yml` and included files named after it (`build.gitlab-ci.yml`). */
const PIPELINE = /\.gitlab-ci\.ya?ml$/;
const PARSE_MS = 100;

const treeOf = (state: EditorState) => ensureSyntaxTree(state, state.doc.length, PARSE_MS) ?? syntaxTree(state);
const sourceOf =
  (state: EditorState): Source =>
  (from, to) =>
    state.sliceDoc(from, to);

function completion(ctx: CompletionContext): CompletionResult | null {
  const parser = ctx.state.facet(language)?.parser;
  const found = parser && nameCompletion((text) => parser.parse(text), ctx.state.doc.toString(), ctx.pos);
  if (!found?.names.length || (!ctx.explicit && found.from === ctx.pos)) return null;
  const rest = found.to - ctx.pos;
  const insert = (text: string) => (view: EditorView, picked: Completion, from: number, to: number) =>
    view.dispatch({
      ...insertCompletionText(view.state, text, from, to + rest),
      annotations: pickedCompletion.of(picked),
    });
  // Without `to`: only what is before the caret filters the names.
  return {
    from: found.from,
    options: found.names.map((label) => ({
      label,
      type: "constant",
      typeText: found.kind === "stage" ? "stage" : "job",
      apply: insert(yamlScalar(label, found.quote)),
    })),
    validFor: /^[\w.:/-]*$/,
  };
}

export function gitlabCiExtension({ path, virtual, large }: EditorDocContext): Extension {
  if (virtual || large || !PIPELINE.test(path)) return [];
  const definition: ContributedDefinition = (view, pos) => {
    const target = targetAt(treeOf(view.state), pos, sourceOf(view.state));
    if (!target) return false;
    void revealRange(path, offsetsToRange(view.state.doc, target.from, target.to));
    return true;
  };
  definition.canHandle = (state, pos) => !!targetAt(treeOf(state), pos, sourceOf(state));
  definition.referenceAt = (state, pos) => referenceAt(treeOf(state), pos, sourceOf(state));
  return EditorState.languageData.of(() => [{ openideaCompletion: completion, [CONTRIBUTED_DEFINITION]: definition }]);
}

export const activate = () => registerEditorContribution({ id: "gitlab-ci.names", extensions: gitlabCiExtension });
