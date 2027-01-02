/**
 * `needs:` in GitHub workflows, which the YAML language server knows only as text: job names
 * complete, Go to Declaration (⌘-click, ⌘B) goes to the job, and names of jobs the workflow does
 * not have and dependencies that run in a circle are reported.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { Diagnostic } from "@/bindings";
import {
  CONTRIBUTED_DEFINITION,
  offsetsToRange,
  registerEditorContribution,
  revealRange,
  type ContributedDefinition,
  type EditorDocContext,
} from "@/editor/api";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { WORKFLOW_CYCLIC_NEEDS_PRODUCER, WORKFLOW_UNDEFINED_NEEDS_PRODUCER } from "@/platform/inspections";
import { findJob, needsCompletion, needsProblems, referenceAt, workflowJobs, type WorkflowJob } from "./jobs";

const WORKFLOW = /\/\.github\/workflows\/[^/]+\.ya?ml$/;
const DELAY_MS = 300;

const parsed = new WeakMap<Text, WorkflowJob[]>();

function jobsOf(doc: Text): WorkflowJob[] {
  let jobs = parsed.get(doc);
  if (!jobs) parsed.set(doc, (jobs = workflowJobs(doc.toString())));
  return jobs;
}

function targetAt(state: EditorState, pos: number): WorkflowJob | undefined {
  const jobs = jobsOf(state.doc);
  const reference = referenceAt(jobs, pos);
  return reference && findJob(jobs, reference.name);
}

function completion(ctx: CompletionContext): CompletionResult | null {
  const { doc } = ctx.state;
  const found = needsCompletion(doc.toString(), jobsOf(doc), ctx.pos);
  if (!found?.names.length || (!ctx.explicit && found.from === ctx.pos)) return null;
  const options = found.names.map((label) => ({ label, type: "constant", typeText: "job" }));
  return { from: found.from, to: found.to, options, validFor: /^[\w-]*$/ };
}

/** How many editors show each file: its diagnostics go away with the last one. */
const viewers = new Map<string, number>();

function publish(path: string, doc: Text | null) {
  const { undefined: missing, cyclic } = needsProblems(doc ? jobsOf(doc) : []);
  const diagnostic = (at: { from: number; to: number }, message: string): Diagnostic => ({
    range: offsetsToRange(doc!, at.from, at.to),
    severity: "error",
    message,
    source: "GitHub Actions",
    code: null,
  });
  setFileDiagnostics(
    path,
    WORKFLOW_UNDEFINED_NEEDS_PRODUCER,
    missing.map(({ name, ...at }) => diagnostic(at, tx`The workflow has no job '${name}'`)),
  );
  setFileDiagnostics(
    path,
    WORKFLOW_CYCLIC_NEEDS_PRODUCER,
    cyclic.map(({ cycle, ...at }) => diagnostic(at, tx`Cyclic job dependency: ${cycle}`)),
  );
}

const inspections = (path: string) =>
  ViewPlugin.define((view) => {
    viewers.set(path, (viewers.get(path) ?? 0) + 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    publish(path, view.state.doc);
    return {
      update: (u) => {
        if (!u.docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(() => publish(path, view.state.doc), DELAY_MS);
      },
      destroy: () => {
        clearTimeout(timer);
        const remaining = (viewers.get(path) ?? 1) - 1;
        if (remaining) viewers.set(path, remaining);
        else {
          viewers.delete(path);
          publish(path, null);
        }
      },
    };
  });

export function workflowNeedsExtension({ path, virtual, large }: EditorDocContext): Extension {
  if (virtual || large || !WORKFLOW.test(path)) return [];
  const definition: ContributedDefinition = (view, pos) => {
    const job = targetAt(view.state, pos);
    if (!job) return false;
    void revealRange(path, offsetsToRange(view.state.doc, job.from, job.to));
    return true;
  };
  definition.referenceAt = (state, pos) => referenceAt(jobsOf(state.doc), pos) ?? null;
  return [
    EditorState.languageData.of((state, pos) => [
      { openideaCompletion: completion },
      ...(targetAt(state, pos) ? [{ [CONTRIBUTED_DEFINITION]: definition }] : []),
    ]),
    inspections(path),
  ];
}

export const activate = () =>
  registerEditorContribution({ id: "github-workflows.needs", extensions: workflowNeedsExtension });
