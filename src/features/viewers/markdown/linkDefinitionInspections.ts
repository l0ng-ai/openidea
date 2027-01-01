/** IDEA's "Unused link definition", "Duplicate link definition" and "Unresolved link label" for `[label]: address` lines. */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import {
  diagnosticsFor,
  holdFileDiagnostics,
  setFileDiagnostics,
  subscribeDiagnostics,
} from "@/editor/lsp/diagnostics";
import { rangeToOffsets } from "@/editor/lsp/positions";
import { tx } from "@/platform/i18n";
import {
  MARKDOWN_DUPLICATE_LINK_DEFINITION_PRODUCER,
  MARKDOWN_UNRESOLVED_LINK_LABEL_PRODUCER,
  MARKDOWN_UNUSED_LINK_DEFINITION_PRODUCER,
} from "@/platform/inspections";
import type { LinkDefinitionProblem } from "./linkDefinitions";

/** Reading a longer file after each edit would hold up typing. */
const MAX_LENGTH = 100_000;
const DELAY_MS = 300;

/** Whether Marksman, the default Markdown server, warns of the same broken link: it does so for `[text][label]`. */
function reportedByMarksman(path: string, doc: Text, { from, to }: LinkDefinitionProblem): boolean {
  return diagnosticsFor(path).some((d) => {
    if (d.source !== "Marksman" || d.code !== "2") return false;
    const range = rangeToOffsets(doc, d.range);
    return range.from < from && range.to === to + 1;
  });
}

export function linkDefinitionInspections({ path, virtual }: EditorDocContext): Extension {
  if (virtual) return [];
  return ViewPlugin.define((view) => {
    const releases = [
      MARKDOWN_UNUSED_LINK_DEFINITION_PRODUCER,
      MARKDOWN_DUPLICATE_LINK_DEFINITION_PRODUCER,
      MARKDOWN_UNRESOLVED_LINK_LABEL_PRODUCER,
    ].map((producer) => holdFileDiagnostics(path, producer));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    /** The document last checked and what was found in it. */
    let checked = view.state.doc;
    let problems: LinkDefinitionProblem[] = [];
    let unresolved: LinkDefinitionProblem[] = [];
    const publish = (producer: string, found: LinkDefinitionProblem[], message: (label: string) => string) =>
      setFileDiagnostics(
        path,
        producer,
        found.map(({ kind, from, to }) => ({
          range: offsetsToRange(checked, from, to),
          severity: "warning",
          message: message(checked.sliceString(from, to)),
          source: "Markdown",
          code: null,
          unnecessary: kind === "unused",
        })),
      );
    const publishUnresolved = (changed: boolean) => {
      const found = problems.filter((p) => p.kind === "unresolved" && !reportedByMarksman(path, checked, p));
      // Publishing calls the subscription below again.
      if (!changed && found.length === unresolved.length && found.every((p, i) => p === unresolved[i])) return;
      unresolved = found;
      publish(MARKDOWN_UNRESOLVED_LINK_LABEL_PRODUCER, found, (label) => tx`Cannot resolve link label '${label}'`);
    };
    const check = async () => {
      const { doc } = view.state;
      let found: LinkDefinitionProblem[] = [];
      if (doc.length <= MAX_LENGTH && /\]:|\]\[|!\[/.test(doc.toString())) {
        const { linkDefinitionProblems } = await import("./linkDefinitions");
        if (destroyed || view.state.doc !== doc) return;
        found = linkDefinitionProblems(doc);
      }
      checked = doc;
      problems = found;
      const ofKind = (kind: LinkDefinitionProblem["kind"]) => problems.filter((p) => p.kind === kind);
      publishUnresolved(true);
      publish(MARKDOWN_UNUSED_LINK_DEFINITION_PRODUCER, ofKind("unused"), () => tx("Unused link definition"));
      publish(MARKDOWN_DUPLICATE_LINK_DEFINITION_PRODUCER, ofKind("duplicate"), () => tx("Duplicate link definition"));
    };
    void check();
    // Marksman's answer comes later than the check, and the inspection profile can hide it.
    const unsubscribe = subscribeDiagnostics(path, () => {
      if (view.state.doc === checked) publishUnresolved(false);
    });
    return {
      update: ({ docChanged }) => {
        if (!docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(() => void check(), DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        unsubscribe();
        for (const release of releases) release();
      },
    };
  });
}
