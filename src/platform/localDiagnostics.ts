/**
 * Diagnostics computed in the UI (Typo, file references, SQL inspections), as
 * full per-(file, producer) replacements like the backend's `diagnostics`
 * event, so the Problems view sees them as well as the editor.
 */
import type { Diagnostic } from "@/bindings";
import { notifyEach } from "./listeners";

type Listener = (path: string, producer: string, items: readonly Diagnostic[]) => void;
type BatchListener = (path: string, publications: readonly LocalDiagnosticPublication[]) => void;

export interface LocalDiagnosticPublication {
  producer: string;
  items: readonly Diagnostic[];
}

const listeners = new Set<Listener>();
const batchListeners = new Set<BatchListener>();

/** Publishes one pass's replacements; batch listeners hear the pass once. */
export function publishLocalDiagnosticsBatch(path: string, publications: readonly LocalDiagnosticPublication[]) {
  if (!publications.length) return;
  for (const { producer, items } of publications)
    notifyEach(listeners, (l) => l(path, producer, items), "local diagnostics");
  notifyEach(batchListeners, (l) => l(path, publications), "local diagnostics");
}

export function publishLocalDiagnostics(path: string, producer: string, items: readonly Diagnostic[]) {
  publishLocalDiagnosticsBatch(path, [{ producer, items }]);
}

export function onLocalDiagnostics(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Batched counterpart used by stores that update once per editor pass for a file. */
export function onLocalDiagnosticsBatch(listener: BatchListener): () => void {
  batchListeners.add(listener);
  return () => batchListeners.delete(listener);
}
