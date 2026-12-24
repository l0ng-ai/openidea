/** IDEA's "Outdated table of contents": a generated table that no longer lists the file's headings, and its update. */
import type { Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  inspectionProfile,
  MARKDOWN_OUTDATED_TOC_INSPECTION,
  MARKDOWN_OUTDATED_TOC_PRODUCER,
} from "@/platform/inspections";
import type { OutdatedTable } from "./tableOfContents";

/** Reading a longer file after each edit would hold up typing. */
const MAX_LENGTH = 100_000;
const DELAY_MS = 300;
const HAS_MARKER = /^<!-- TOC -->[ \t]*$/m;

export function outdatedTableInspection({ path, virtual }: EditorDocContext): Extension {
  if (virtual) return [];
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, MARKDOWN_OUTDATED_TOC_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: [] as OutdatedTable[],
      update: (u: { docChanged: boolean }) => {
        if (!u.docChanged) return;
        value.found = [];
        clearTimeout(timer);
        timer = setTimeout(() => void check(), DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        release();
      },
    };
    const check = async () => {
      const { doc } = view.state;
      let found: OutdatedTable[] = [];
      if (doc.length <= MAX_LENGTH && HAS_MARKER.test(doc.toString())) {
        const { outdatedTables } = await import("./tableOfContents");
        if (destroyed || view.state.doc !== doc) return;
        found = outdatedTables(doc);
      }
      value.found = found;
      setFileDiagnostics(
        path,
        MARKDOWN_OUTDATED_TOC_PRODUCER,
        found.map(({ start }) => {
          const { from, to } = doc.line(start + 1);
          return {
            range: offsetsToRange(doc, from, to),
            severity: "warning",
            message: tx`The table of contents does not match the headings of the file`,
            source: "Markdown",
            code: null,
          };
        }),
      );
    };
    void check();
    return value;
  });

  /** The update of each outdated table that `from`–`to` touches: its first marker, where the warning is, or all of it. */
  const fixes = (view: EditorView, from: number, to: number, whole: boolean): ContributedIntention[] => {
    if (view.state.readOnly || inspectionProfile()[MARKDOWN_OUTDATED_TOC_INSPECTION]?.enabled === false) return [];
    const { doc } = view.state;
    return (view.plugin(plugin)?.found ?? [])
      .filter((t) => from <= doc.line((whole ? t.end : t.start) + 1).to && to >= doc.line(t.start + 1).from)
      .map(({ start, from, to, insert }) => ({
        id: `markdown.updateTableOfContents:${start}`,
        label: tx`Update Table of Contents`,
        quickFix: true,
        emphasis: true,
        run: () => {
          // The document may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          view.dispatch({ changes: { from, to, insert }, userEvent: "input" });
        },
      }));
  };
  return [
    plugin,
    quickFixProviders.of((view, from, to) => fixes(view, from, to, false)),
    intentionProviders.of((view) => {
      const { from, to } = view.state.selection.main;
      return fixes(view, from, to, true);
    }),
  ];
}
