/**
 * Shares the parser's `PythonFacts` between the Python inspection plugins: they all inspect the
 * same document text, so the first one to ask starts the request and the others await its
 * promise instead of each sending an identical `docPythonFacts` call and transferring the facts
 * again.
 */
import type { Text } from "@codemirror/state";
import { lspRequest } from "@/editor/lsp/lsp";
import { commands, type PythonFacts } from "@/platform/ipc";

interface Entry {
  doc: number;
  facts: Promise<PythonFacts>;
}

/**
 * Keyed by the CodeMirror `Text` snapshot: `Text` is immutable and replaced on every edit, so all
 * plugins looking at the same editor state share one request while any edit starts a new one
 * (the backend document version changes with it). The doc id is checked too, so the same `Text`
 * object read for another document does not receive this document's facts.
 */
const entries = new WeakMap<Text, Entry>();

/** `docPythonFacts(doc)` for the document text `text`, shared by all callers with the same text and doc. */
export function pythonFactsOf(doc: number, text: Text): Promise<PythonFacts> {
  const cached = entries.get(text);
  if (cached && cached.doc === doc) return cached.facts;
  const entry: Entry = { doc, facts: lspRequest(() => commands.docPythonFacts(doc)) };
  entries.set(text, entry);
  // Failed requests are not cached: the next run asks again (a cancelled request is retried too).
  // Observing the rejection here through `then`'s handler keeps this cleanup promise fulfilled so
  // it never surfaces as an unhandled rejection; callers still receive the original rejection.
  void entry.facts.then(
    () => {},
    () => {
      if (entries.get(text) === entry) entries.delete(text);
    },
  );
  return entry.facts;
}
