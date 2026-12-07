/** Text / Data tab of each open CSV editor, and a counter of each CSV file's text changes. */
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { create } from "zustand";
import { registerEditorContribution } from "@/editor/api";
import { isCsvPath } from "./csv";
import type { DataSearch } from "./DataView";

export type CsvMode = "text" | "data";

export const useCsvModes = create<Record<string, CsvMode | undefined>>(() => ({}));
export const useCsvSourceHidden = (tabId: string) => useCsvModes((s) => s[tabId] === "data");

const LAST_MODE_KEY = "openidea.csv.lastMode.v1";

/** The view a newly opened CSV editor starts in: the one last chosen in any CSV editor, else Text. */
export function initialCsvMode(): CsvMode {
  try {
    return localStorage.getItem(LAST_MODE_KEY) === "data" ? "data" : "text";
  } catch {
    return "text";
  }
}

/** Switches one CSV editor's view; later CSV editors open in it too. */
export function selectCsvMode(tabId: string, mode: CsvMode): void {
  useCsvModes.setState({ [tabId]: mode });
  try {
    localStorage.setItem(LAST_MODE_KEY, mode);
  } catch {
    // The choice still holds for this editor.
  }
}

/** The last caret a navigation placed in each CSV file's text (Find in Files, Go to Line…). */
export const useCsvReveals = create<Record<string, { offset: number; seq: number } | undefined>>(() => ({}));
let revealSeq = 0;

/** Bumped when a CSV file's text changes. */
/** Each CSV file's table search (bar shown, query, options), kept while its tab is in the background, as an editor's Find bar is. */
export const useCsvSearches = create<Record<string, { open: boolean; search: DataSearch } | undefined>>(() => ({}));
/** The last search of any CSV table: a file whose bar opens for the first time starts from it, as IDEA's Find does. */
export const useCsvLastSearch = create<{ search: DataSearch | null }>(() => ({ search: null }));

export const useCsvVersions = create<Record<string, number | undefined>>(() => ({}));
const bump = (path: string) => useCsvVersions.setState((s) => ({ [path]: (s[path] ?? 0) + 1 }));
const TEXT_DELAY = 300;

export function registerCsvLiveSource(): () => void {
  return registerEditorContribution({
    id: "database.csvLive",
    extensions: (ctx) =>
      !ctx.virtual && isCsvPath(ctx.path)
        ? [
            ViewPlugin.fromClass(
              class {
                private timer: ReturnType<typeof setTimeout> | undefined;
                constructor(_view: EditorView) {
                  bump(ctx.path);
                }
                update(u: ViewUpdate) {
                  if (u.transactions.some((tr) => tr.isUserEvent("select.reveal")))
                    useCsvReveals.setState({ [ctx.path]: { offset: u.state.selection.main.head, seq: ++revealSeq } });
                  if (!u.docChanged) return;
                  clearTimeout(this.timer);
                  this.timer = setTimeout(() => bump(ctx.path), TEXT_DELAY);
                }
                destroy() {
                  clearTimeout(this.timer);
                }
              },
            ),
          ]
        : [],
  });
}
