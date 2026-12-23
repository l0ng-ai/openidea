import { afterEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { attachDocument } from "@/editor/api";
import { ipcBackend, type MemoryBackend } from "@/editor/core/backend";
import { DocumentManager } from "@/editor/core/model/document";

const mocks = vi.hoisted(() => ({
  label: "diff-project-2-1",
  listeners: new Map<string, (event: { payload: unknown }) => unknown>(),
  notify: vi.fn(),
  closeRequested: null as null | ((event: { preventDefault(): void }) => Promise<void>),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: mocks.label,
    listen: async (event: string, handler: (event: { payload: unknown }) => unknown) => {
      mocks.listeners.set(event, handler);
      return () => mocks.listeners.delete(event);
    },
    onCloseRequested: async (callback: typeof mocks.closeRequested) => {
      mocks.closeRequested = callback;
      return () => {};
    },
    setTitle: async () => {},
    setFocus: async () => {},
    close: async () => {},
  }),
}));
// Delivers an event to the listener for it: the diff window and its project window use distinct events.
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: async (_target: string, event: string, payload: unknown) => {
    await mocks.listeners.get(event)?.({ payload });
  },
}));
vi.mock("@/editor/core/backend", async (original) => {
  const module = await original<typeof import("@/editor/core/backend")>();
  return { ...module, ipcBackend: module.createMemoryBackend({ "/p/a.ts": "saved\n" }) };
});
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  restoreRemote: () => new Promise(() => {}),
}));
vi.mock("./diffWindowSave", () => ({ installDiffWindowSave: async () => () => {} }));
vi.mock("./stagedDocument", () => ({ saveStagedDocuments: async () => {} }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));

import { activateDiffWindow, installDiffEditorHost, openSource } from "./DiffWindow";
import { gitRevisionUri } from "@/platform/virtualDocs";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import type { ProjectInfo } from "@/platform/ipc";
import { useVcs } from "./store";

const backend = ipcBackend as MemoryBackend;

/** The project window's side: holds each handed-over document, or answers `error`. */
function projectWindow(error?: string) {
  const project = new DocumentManager(backend, { settings: () => null, notify: () => {} });
  mocks.listeners.set("openidea://documents/adopt", async ({ payload }) => {
    const { id, paths } = payload as { id: string; paths: string[] };
    const docs = error ? undefined : await Promise.all(paths.map(async (path) => (await project.acquire(path)).doc));
    await mocks.listeners.get("openidea://documents/adopted")?.({ payload: { id, docs, error } });
  });
  return project;
}

/** Opens `/p/a.ts` in a diff window, edits it, and makes it read-only on disk. */
async function editReadOnly() {
  let readOnly: Parameters<NonNullable<MemoryBackend["onReadOnly"]>>[0] = () => {};
  backend.onReadOnly = (handler) => {
    readOnly = handler;
    return () => {};
  };
  const stop = activateDiffWindow("project-2");
  const doc = await attachDocument("/p/a.ts");
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  view.dispatch({ changes: { from: 0, insert: "mine " } });
  readOnly({ doc: doc.doc, readOnly: true });
  view.destroy();
  doc.release();
  await vi.waitFor(() => expect(mocks.closeRequested).not.toBeNull());
  return { doc, stop };
}

afterEach(() => {
  delete backend.onReadOnly;
  mocks.listeners.clear();
  mocks.closeRequested = null;
});

it("keeps changes to a file made read-only on disk in the project window when it closes", async () => {
  const project = projectWindow();
  const { doc, stop } = await editReadOnly();
  try {
    const event = { preventDefault: vi.fn() };
    await mocks.closeRequested!(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(backend.files.get("/p/a.ts")).toBe("saved\n");
    expect(backend.docs.get(doc.doc)?.text).toBe("mine saved\n");
    expect(project.get("/p/a.ts")?.getMeta().dirty).toBe(true);
  } finally {
    stop();
    await Promise.all([...project.byId.values()].map((model) => backend.close(model.doc)));
  }
});

it("stays open with the changes when the project window cannot take them", async () => {
  projectWindow("Cannot open /p/a.ts");
  const { doc, stop } = await editReadOnly();
  try {
    const event = { preventDefault: vi.fn() };
    await mocks.closeRequested!(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ body: "Cannot open /p/a.ts" }));
    expect(backend.docs.get(doc.doc)?.text).toBe("mine saved\n");
  } finally {
    stop();
    await backend.close(doc.doc);
  }
});

it("keeps a file changed on disk since it was edited in the diff, with autosave on", async () => {
  const project = projectWindow();
  const stop = activateDiffWindow("project-2");
  const doc = await attachDocument("/p/a.ts");
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  const before = backend.files.get("/p/a.ts");
  view.dispatch({ changes: { from: 0, insert: "mine " } });
  view.destroy();
  doc.release();
  // The backend's autosave refuses a file changed on disk after the buffer was edited.
  backend.autosave = vi.fn(async () => false);
  try {
    await vi.waitFor(() => expect(mocks.closeRequested).not.toBeNull());
    const event = { preventDefault: vi.fn() };
    await mocks.closeRequested!(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(backend.files.get("/p/a.ts")).toBe(before);
    expect(backend.docs.get(doc.doc)?.text).toBe(`mine ${before}`);
    expect(project.get("/p/a.ts")?.getMeta().dirty).toBe(true);
  } finally {
    delete backend.autosave;
    stop();
    await Promise.all([...project.byId.values()].map((model) => backend.close(model.doc)));
  }
});

it("opens a diff window's historical target with its selection only inside the project repository", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const openFile = vi.fn(async () => {});
  provideEditorService({ openFile } as unknown as EditorService);
  const { project } = useProject.getState();
  const { roots } = useVcs.getState();
  useProject.setState({ project: { root: "/p" } as ProjectInfo });
  useVcs.setState({ roots: ["/p"] });
  const stop = installDiffEditorHost();
  try {
    const uri = gitRevisionUri("/p", "HEAD", "/p/StaffMapper.xml");
    const options = { selection: { line: 1, col: 11, endLine: 1, endCol: 19 } };
    await openSource("project-2", uri, options);
    await openSource("project-2", gitRevisionUri("/p", "HEAD", "/p/../other/File.xml"));
    await openSource("project-2", gitRevisionUri("/outside", "HEAD", "/p/File.xml"));
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(openFile).toHaveBeenCalledWith(uri, options);
  } finally {
    stop();
    provideEditorService(undefined);
    useProject.setState({ project });
    useVcs.setState({ roots });
    vi.unstubAllGlobals();
  }
});
