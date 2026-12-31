/** IDEA's inline watches: expressions evaluated at every stop and shown at the end of an editor line. */
import { create } from "zustand";
import { Facet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { editorsFor } from "@/editor/api";
import { movedPath } from "@/platform/fileOps";
import type { FileMove, StackFrame, Variable } from "@/platform/ipc";
import { sanitizeLineMark, type LineMark } from "@/platform/lineMark";
import { activeSession, evaluate, useDebug } from "./state";

export interface InlineWatch extends LineMark {
  id: string;
  path: string;
  expression: string;
}

/** Where a new watch goes. */
export type WatchPlace = Pick<InlineWatch, "path" | "line">;

export interface InlineWatchResult {
  variable: Variable | null;
  error: string | null;
}

interface InlineWatchState {
  /** The project the watches belong to; without one they aren't stored. */
  root: string | null;
  watches: readonly InlineWatch[];
  /** The stop and frame `results` were evaluated in; `null` while nothing is suspended. */
  stop: string | null;
  results: Readonly<Record<string, InlineWatchResult>>;
}

export const useInlineWatches = create<InlineWatchState>(() => ({ root: null, watches: [], stop: null, results: {} }));

const PREFIX = "openidea.debugger.inlineWatches:";

function setWatches(watches: readonly InlineWatch[]) {
  useInlineWatches.setState({ watches });
  const { root } = useInlineWatches.getState();
  if (root == null) return;
  try {
    localStorage.setItem(PREFIX + root, JSON.stringify(watches));
  } catch {
    // Storage unavailable: the watches last for this session only.
  }
}

const isWatch = (w: unknown): w is InlineWatch => {
  const { id, path, line, expression } = (w ?? {}) as Partial<InlineWatch>;
  return (
    typeof id === "string" &&
    typeof path === "string" &&
    Number.isInteger(line) &&
    line! >= 0 &&
    typeof expression === "string" &&
    !!expression
  );
};

/** The inline watches of the project at `root`. */
export function loadInlineWatches(root: string | null) {
  let stored: unknown = null;
  try {
    stored = root == null ? null : JSON.parse(localStorage.getItem(PREFIX + root) ?? "null");
  } catch {
    // Unreadable: start without inline watches.
  }
  const watches = (Array.isArray(stored) ? stored : []).filter(isWatch).map((w) => {
    const { id, path, line, expression } = w;
    return { id, path, line, expression, ...sanitizeLineMark(w) };
  });
  useInlineWatches.setState({ root, watches });
}

export const inlineWatchesOf = (path: string) => useInlineWatches.getState().watches.filter((w) => w.path === path);

export function addInlineWatch(path: string, line: number, text: string) {
  const expression = text.trim();
  const { watches } = useInlineWatches.getState();
  if (!expression || watches.some((w) => w.path === path && w.line === line && w.expression === expression)) return;
  setWatches([...watches, { id: crypto.randomUUID(), path, line, expression }]);
}

export function editInlineWatch(id: string, text: string) {
  const expression = text.trim();
  if (!expression) return;
  setWatches(useInlineWatches.getState().watches.map((w) => (w.id === id ? { ...w, expression } : w)));
}

export function removeInlineWatch(id: string) {
  setWatches(useInlineWatches.getState().watches.filter((w) => w.id !== id));
}

/** The file an editor shows. */
export const debugDocPath = Facet.define<string>();
/** The highlighted execution line, which follows edits made while suspended. */
export const executionLine = Facet.define<number>();

/** The line at `pos` of an editor. */
export function placeAt(view: EditorView, pos: number): WatchPlace | undefined {
  const path = view.state.facet(debugDocPath)[0];
  return path === undefined ? undefined : { path, line: view.state.doc.lineAt(pos).number - 1 };
}

/** The selected frame's execution line, where its editor shows it now. */
export function placeOfFrame(frame: StackFrame | undefined): WatchPlace | undefined {
  if (!frame?.path) return undefined;
  const shown = editorsFor(frame.path)[0]?.view.state.facet(executionLine)[0];
  return { path: frame.path, line: shown ?? frame.line };
}

/** Puts back the file's watches after they were moved to other lines, in the order they have. */
export function replaceInlineWatches(path: string, moved: readonly InlineWatch[]) {
  const byId = new Map(moved.map((w) => [w.id, w]));
  setWatches(useInlineWatches.getState().watches.map((w) => (w.path === path && byId.get(w.id)) || w));
}

/** Files were renamed or moved: their inline watches follow. */
export function moveInlineWatches(moves: readonly FileMove[]) {
  const { watches } = useInlineWatches.getState();
  const next = watches.map((w) => {
    const path = movedPath(w.path, moves);
    return path === w.path ? w : { ...w, path };
  });
  if (next.some((w, i) => w !== watches[i])) setWatches(next);
}

/**
 * Evaluates the watches of the selected frame's file at every stop, frame change and Set Value.
 * Between those, only an added or edited watch is evaluated: an expression can have side effects.
 */
export function installInlineWatchEvaluation(): () => void {
  /** The expression each watch was evaluated with at the current stop. */
  const asked = new Map<string, string>();
  const refresh = () => {
    const session = activeSession();
    const frame = session?.status === "paused" ? session.frames.find((f) => f.id === session.selectedFrame) : undefined;
    const { stopSeq, variablesEpoch } = useDebug.getState();
    const stop = session && frame?.path ? `${session.id}:${frame.id}:${stopSeq}:${variablesEpoch}` : null;
    if (stop !== useInlineWatches.getState().stop) {
      asked.clear();
      useInlineWatches.setState({ stop, results: {} });
    }
    if (!session || !frame?.path || stop == null) return;
    for (const { id, expression } of inlineWatchesOf(frame.path)) {
      if (asked.get(id) === expression) continue;
      asked.set(id, expression);
      // An edited watch must not show the value of its previous expression.
      const { [id]: previous, ...results } = useInlineWatches.getState().results;
      if (previous) useInlineWatches.setState({ results });
      const settle = (result: InlineWatchResult) => {
        if (useInlineWatches.getState().stop !== stop || asked.get(id) !== expression) return;
        useInlineWatches.setState((s) => ({ results: { ...s.results, [id]: result } }));
      };
      evaluate(expression, "watch", session).then(
        (variable) => settle({ variable, error: null }),
        (e) => settle({ variable: null, error: e instanceof Error ? e.message : String(e) }),
      );
    }
  };
  const unsubscribe = [
    useDebug.subscribe((s, prev) => {
      if (
        s.sessions !== prev.sessions ||
        s.active !== prev.active ||
        s.stopSeq !== prev.stopSeq ||
        s.variablesEpoch !== prev.variablesEpoch
      )
        refresh();
    }),
    useInlineWatches.subscribe((s, prev) => {
      if (s.watches !== prev.watches) refresh();
    }),
  ];
  refresh();
  return () => unsubscribe.forEach((u) => u());
}
