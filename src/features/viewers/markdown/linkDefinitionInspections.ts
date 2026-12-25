/** IDEA's "Unused link definition" and "Duplicate link definition" for `[label]: address` lines. */
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  MARKDOWN_DUPLICATE_LINK_DEFINITION_PRODUCER,
  MARKDOWN_UNUSED_LINK_DEFINITION_PRODUCER,
} from "@/platform/inspections";
import type { LinkDefinitionProblem } from "./linkDefinitions";

/** Reading a longer file after each edit would hold up typing. */
const MAX_LENGTH = 100_000;
const DELAY_MS = 300;

export function linkDefinitionInspections({ path, virtual }: EditorDocContext): Extension {
  if (virtual) return [];
  return ViewPlugin.define((view) => {
    const releases = [MARKDOWN_UNUSED_LINK_DEFINITION_PRODUCER, MARKDOWN_DUPLICATE_LINK_DEFINITION_PRODUCER].map(
      (producer) => holdFileDiagnostics(path, producer),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    const check = async () => {
      const { doc } = view.state;
      let problems: LinkDefinitionProblem[] = [];
      if (doc.length <= MAX_LENGTH && doc.toString().includes("]:")) {
        const { linkDefinitionProblems } = await import("./linkDefinitions");
        if (destroyed || view.state.doc !== doc) return;
        problems = linkDefinitionProblems(doc);
      }
      const publish = (kind: LinkDefinitionProblem["kind"], producer: string, message: string) =>
        setFileDiagnostics(
          path,
          producer,
          problems
            .filter((p) => p.kind === kind)
            .map(({ from, to }) => ({
              range: offsetsToRange(doc, from, to),
              severity: "warning",
              message,
              source: "Markdown",
              code: null,
              unnecessary: kind === "unused",
            })),
        );
      publish("unused", MARKDOWN_UNUSED_LINK_DEFINITION_PRODUCER, tx("Unused link definition"));
      publish("duplicate", MARKDOWN_DUPLICATE_LINK_DEFINITION_PRODUCER, tx("Duplicate link definition"));
    };
    void check();
    return {
      update: ({ docChanged }) => {
        if (!docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(() => void check(), DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        for (const release of releases) release();
      },
    };
  });
}
