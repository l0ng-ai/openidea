import { Facet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";

/** The document of a reviewing editor. */
export const reviewContext = Facet.define<EditorDocContext, EditorDocContext | null>({
  combine: (values) => values[0] ?? null,
});

export interface HunkActions {
  undo: (view: EditorView, hunk: number) => void;
  keep: (view: EditorView, hunk: number) => void;
}

/** What the buttons under a hunk do; the editor wires it, so widgets need no knowledge of it. */
export const reviewActions = Facet.define<HunkActions, HunkActions | null>({
  combine: (values) => values[0] ?? null,
});
