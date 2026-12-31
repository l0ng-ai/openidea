import type { EditorView } from "@codemirror/view";
import { notifyEach } from "@/platform/listeners";

export interface FocusedEditorContext {
  view: EditorView;
  doc: number;
  path: string;
  language: string;
  context: "code" | "comment" | "string" | "unknown";
  /** Revision of this open document's visible text, not a backend acknowledgement. */
  documentVersion: number;
}

// Undefined: the same editor temporarily shows text that has no document revision.
type Source = () => FocusedEditorContext | null | undefined;
type Listener = (snapshot: FocusedEditorContext | null) => void;
const listeners = new Set<Listener>();
let focused: Source | null = null;
let previous: FocusedEditorContext | null = null;

function emit(sample: FocusedEditorContext | null) {
  previous = sample;
  notifyEach(listeners, (listener) => listener(sample), "focused editor context");
}

/** The real focused slot, not the last focused editor retained by the status bar. */
export function updateFocusedContext(source: Source) {
  if (focused !== source) {
    if (previous) emit(null);
    focused = source;
  }
  if (!listeners.size) return; // No parser lookup for plugins that do not subscribe.
  const sample = source();
  if (sample === undefined) return;
  if (!sample) {
    if (previous) emit(null);
    return;
  }
  if (
    previous &&
    previous.view === sample.view &&
    previous.doc === sample.doc &&
    previous.path === sample.path &&
    previous.context === sample.context &&
    previous.language === sample.language
  )
    return;
  if (previous && (previous.doc !== sample.doc || previous.path !== sample.path || previous.view !== sample.view))
    emit(null);
  emit(sample);
}

export function clearFocusedContext(source: Source) {
  if (focused !== source) return; // A delayed blur/destruction from another split.
  focused = null;
  if (previous) emit(null);
}

export function observeFocusedEditorContext(listener: Listener): () => void {
  const first = listeners.size === 0;
  listeners.add(listener);
  const sample = focused?.() ?? null;
  if (first) previous = sample;
  if (sample) listener(sample);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) previous = null;
  };
}
