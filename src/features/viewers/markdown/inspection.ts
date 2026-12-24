/** What the inspections of a Markdown file share: a check after each pause in typing, its warnings and their fixes. */
import type { ChangeSpec, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { inspectionProfile } from "@/platform/inspections";

/** Reading a longer file after each edit would hold up typing. */
const MAX_LENGTH = 100_000;
const DELAY_MS = 300;

export interface MarkdownProblem {
  /** The text with the warning. */
  from: number;
  to: number;
  /** Where Alt+Enter offers the fix up to, when that is further than the warning. */
  reach?: number;
  changes: ChangeSpec;
}

export interface MarkdownInspection {
  /** Its entry in the inspection profile, and the diagnostics it owns. */
  inspection: string;
  producer: string;
  message: () => string;
  fix: { id: string; label: () => string };
  /** Whether `text` can have a problem at all, so that most files are never parsed. */
  applies: (text: string) => boolean;
  /** Loads the check, which may bring in a parser. */
  load: () => Promise<(doc: Text) => MarkdownProblem[]>;
}

export function markdownInspection(
  { path, virtual }: EditorDocContext,
  { inspection, producer, message, fix, applies, load }: MarkdownInspection,
): Extension {
  if (virtual) return [];
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, producer);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: [] as MarkdownProblem[],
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
      let found: MarkdownProblem[] = [];
      if (doc.length <= MAX_LENGTH && applies(doc.toString())) {
        const find = await load();
        if (destroyed || view.state.doc !== doc) return;
        found = find(doc);
      }
      value.found = found;
      setFileDiagnostics(
        path,
        producer,
        found.map(({ from, to }) => ({
          range: offsetsToRange(doc, from, to),
          severity: "warning",
          message: message(),
          source: "Markdown",
          code: null,
        })),
      );
    };
    void check();
    return value;
  });

  /** The fix of each problem that `from`–`to` touches: its warning, or as far as it reaches. */
  const fixes = (view: EditorView, from: number, to: number, whole: boolean): ContributedIntention[] => {
    if (view.state.readOnly || inspectionProfile()[inspection]?.enabled === false) return [];
    const { doc } = view.state;
    return (view.plugin(plugin)?.found ?? [])
      .filter((p) => from <= (whole ? (p.reach ?? p.to) : p.to) && to >= p.from)
      .map((p) => ({
        id: `${fix.id}:${p.from}`,
        label: fix.label(),
        quickFix: true,
        emphasis: true,
        run: () => {
          // The document may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          view.dispatch({ changes: p.changes, userEvent: "input" });
        },
      }));
  };
  return [
    plugin,
    quickFixProviders.of((view, from, to) => fixes(view, from, to, false)),
    intentionProviders.of((view) => {
      // Not the whole selection: each problem in it would add the same entry again.
      const { head } = view.state.selection.main;
      return fixes(view, head, head, true);
    }),
  ];
}
