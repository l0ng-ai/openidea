import { afterEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { attachDocument } from "@/editor/api";
import { ipcBackend, type MemoryBackend } from "@/editor/core/backend";
import { DocumentManager } from "@/editor/core/model/document";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => unknown>(),
  destroy: vi.fn(async () => {}),
  error: vi.fn(),
  closeRequested: null as null | ((event: { preventDefault(): void }) => Promise<void>),
}));
const listen = async (event: string, handler: (event: { payload: unknown }) => unknown) => {
  mocks.listeners.set(event, handler);
  return () => mocks.listeners.delete(event);
};
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    label: "deployment-project-2",
    listen: async () => () => {},
    onCloseRequested: async (callback: typeof mocks.closeRequested) => {
      mocks.closeRequested = callback;
      return () => {};
    },
    destroy: mocks.destroy,
    close: async () => {},
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "deployment-project-2", listen }) }));
// Delivers an event to the listener for it: the comparison and its project window use distinct events.
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: async (_target: string, event: string, payload: unknown) => {
    await mocks.listeners.get(event)?.({ payload });
  },
}));
vi.mock("@/editor/core/backend", async (original) => {
  const module = await original<typeof import("@/editor/core/backend")>();
  return { ...module, ipcBackend: module.createMemoryBackend({ "/p/a.php": "saved\n" }) };
});
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: { windowTakeLaunch: async () => null },
}));
vi.mock("@/workbench/messages", () => ({ ask: vi.fn(), showError: mocks.error }));
vi.mock("./actions", () => ({ openSync: vi.fn(), closeSync: vi.fn() }));
vi.mock("./windowBridge", () => ({ openDeploymentSource: vi.fn() }));
vi.mock("./Dialogs", () => ({ SecretDialog: () => null }));
vi.mock("./SyncDialog", () => ({ SyncDialog: () => null }));
vi.mock("@/workbench/OverlayHost", () => ({ OverlayHost: () => null }));
vi.mock("@/workbench/TitleBar", () => ({ TitleBar: () => null }));

import { activateDeploymentWindow } from "./window";

const backend = ipcBackend as MemoryBackend;

afterEach(() => {
  delete backend.onReadOnly;
  mocks.listeners.clear();
});

it("keeps changes to a file made read-only on disk in the project window when it closes", async () => {
  // The project window's side: holds each handed-over document.
  const project = new DocumentManager(backend, { settings: () => null, notify: () => {} });
  mocks.listeners.set("openidea://documents/adopt", async ({ payload }) => {
    const { id, paths } = payload as { id: string; paths: string[] };
    const docs = await Promise.all(paths.map(async (path) => (await project.acquire(path)).doc));
    await mocks.listeners.get("openidea://documents/adopted")?.({ payload: { id, docs } });
  });
  let readOnly: Parameters<NonNullable<MemoryBackend["onReadOnly"]>>[0] = () => {};
  backend.onReadOnly = (handler) => {
    readOnly = handler;
    return () => {};
  };
  const stop = activateDeploymentWindow("project-2");
  const doc = await attachDocument("/p/a.php");
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  try {
    view.dispatch({ changes: { from: 0, insert: "mine " } });
    readOnly({ doc: doc.doc, readOnly: true });
    view.destroy();
    doc.release();
    await vi.waitFor(() => expect(mocks.closeRequested).not.toBeNull());
    await mocks.closeRequested!({ preventDefault: () => {} });
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(backend.files.get("/p/a.php")).toBe("saved\n");
    expect(backend.docs.get(doc.doc)?.text).toBe("mine saved\n");
    expect(project.get("/p/a.php")?.getMeta().dirty).toBe(true);
  } finally {
    stop();
    await Promise.all([...project.byId.values()].map((model) => backend.close(model.doc)));
  }
});

it("saves text typed while the closing save is written before it releases the documents", async () => {
  mocks.destroy.mockClear();
  mocks.error.mockClear();
  backend.files.set("/p/b.php", "saved\n");
  const stop = activateDeploymentWindow("project-2");
  const doc = await attachDocument("/p/b.php");
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  const save = backend.save;
  try {
    view.dispatch({ changes: { from: 0, insert: "mine " } });
    let typed = false;
    backend.save = async (...args) => {
      const saved = await save.apply(backend, args);
      if (!typed) {
        typed = true;
        view.dispatch({ changes: { from: 0, insert: "late " } });
      }
      return saved;
    };
    await vi.waitFor(() => expect(mocks.closeRequested).not.toBeNull());
    await mocks.closeRequested!({ preventDefault: () => {} });
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(backend.files.get("/p/b.php")).toBe("late mine saved\n");
  } finally {
    backend.save = save;
    view.destroy();
    doc.release();
    stop();
  }
});

it("keeps a file changed on disk since it was edited in the comparison, with autosave on", async () => {
  mocks.destroy.mockClear();
  mocks.error.mockClear();
  const project = new DocumentManager(backend, { settings: () => null, notify: () => {} });
  mocks.listeners.set("openidea://documents/adopt", async ({ payload }) => {
    const { id, paths } = payload as { id: string; paths: string[] };
    const docs = await Promise.all(paths.map(async (path) => (await project.acquire(path)).doc));
    await mocks.listeners.get("openidea://documents/adopted")?.({ payload: { id, docs } });
  });
  const stop = activateDeploymentWindow("project-2");
  const doc = await attachDocument("/p/a.php");
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  const before = backend.files.get("/p/a.php");
  // The backend's autosave refuses a file changed on disk after the buffer was edited.
  backend.autosave = vi.fn(async () => false);
  try {
    view.dispatch({ changes: { from: 0, insert: "mine " } });
    view.destroy();
    doc.release();
    await vi.waitFor(() => expect(mocks.closeRequested).not.toBeNull());
    await mocks.closeRequested!({ preventDefault: () => {} });
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(backend.files.get("/p/a.php")).toBe(before);
    expect(backend.docs.get(doc.doc)?.text).toBe(`mine ${before}`);
    expect(project.get("/p/a.php")?.getMeta().dirty).toBe(true);
  } finally {
    delete backend.autosave;
    stop();
    await Promise.all([...project.byId.values()].map((model) => backend.close(model.doc)));
  }
});
