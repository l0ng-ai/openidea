import type { EditorView } from "@codemirror/view";

/** The latest go-to gesture per editor; an older one answered later must not navigate or show anything. */
const latestGesture = new WeakMap<EditorView, number>();
let gestures = 0;

/** The latest go-to gesture on `view`, 0 before the first one. */
export function currentGesture(view: EditorView): number {
  return latestGesture.get(view) ?? 0;
}

/** Records a new go-to gesture on `view` and returns it. */
export function nextGesture(view: EditorView): number {
  latestGesture.set(view, ++gestures);
  return gestures;
}

/** The latest go-to gesture in any editor. */
export const lastGesture = () => gestures;
