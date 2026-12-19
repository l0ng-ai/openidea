/**
 * App-wide in-app update install progress and lifecycle events (`ide://update-install`),
 * shared by project/welcome/LightEdit windows and Settings › Updates.
 */
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { t } from "./i18n";
import { isTauri, type RequestId, type UpdateProgress, type UpdateSource } from "./ipc";
import { notifyEach } from "./listeners";

export const UPDATE_INSTALL_EVENT = "ide://update-install";

export type UpdateInstallSnapshot = {
  id: number;
  version: string | null;
  source: UpdateSource;
  requestId: RequestId;
} & (
  | { phase: "downloading"; downloaded: number; total: number | null }
  | { phase: "installing" }
  | { phase: "installed" }
  | { phase: "cancelled" }
  | { phase: "failed"; message: string }
);

type Handler = (snapshot: UpdateInstallSnapshot) => void;

const handlers = new Set<Handler>();
let unlisten: Promise<UnlistenFn> | null = null;

function dispatch(snapshot: UpdateInstallSnapshot) {
  notifyEach(handlers, (h) => h(snapshot), "update install event");
}

function hasTauriInternals() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function ensureListening() {
  if (unlisten || !isTauri() || !hasTauriInternals()) return;
  unlisten = getCurrentWebviewWindow().listen<UpdateInstallSnapshot>(UPDATE_INSTALL_EVENT, ({ payload }) =>
    dispatch(payload),
  );
}

/** Resolves once app-wide update install events reach this window's handlers. */
export async function updateInstallEventsReady(): Promise<void> {
  ensureListening();
  await unlisten;
}

/** Subscribes to app-wide update install snapshots; returns an unsubscribe function. */
export function onUpdateInstall(handler: Handler): () => void {
  ensureListening();
  handlers.add(handler);
  return () => handlers.delete(handler);
}

/** Test helper: dispatch an update install snapshot as if it came from the backend. */
export function emitLocalUpdateInstall(snapshot: UpdateInstallSnapshot): void {
  dispatch(snapshot);
}

export function isActiveInstall(snapshot: UpdateInstallSnapshot | null): boolean {
  return snapshot?.phase === "downloading" || snapshot?.phase === "installing";
}

export function snapshotToProgress(snapshot: UpdateInstallSnapshot): UpdateProgress | null {
  if (snapshot.phase === "downloading") {
    return { type: "downloading", downloaded: snapshot.downloaded, total: snapshot.total };
  }
  if (snapshot.phase === "installing") return { type: "installing" };
  return null;
}

function megabytes(bytes: number) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** Download/install progress formatted as a task message and fraction. */
export function formatUpdateProgress(p: UpdateProgress): { message: string; fraction: number | null } {
  if (p.type === "installing") return { message: t("app.update.installingMessage"), fraction: null };
  const done = p.downloaded ?? 0;
  if (p.total) {
    return {
      message: t("app.update.progress", { done: megabytes(done), total: megabytes(p.total) }),
      fraction: Math.min(1, done / p.total),
    };
  }
  return { message: t("app.update.progressUnknown", { done: megabytes(done) }), fraction: null };
}
