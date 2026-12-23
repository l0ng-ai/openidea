import { afterEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { attachDocument } from "@/editor/api";
import { useProject } from "@/platform/project";
import { _resetLanguages } from "./cm/languages";
import { ipcBackend, type MemoryBackend } from "./backend";
import { activateEmbeddedDocuments, installEmbeddedDocumentHost } from "./embeddedDocuments";
import { DocumentManager } from "./model/document";

const tauri = vi.hoisted(() => ({
  label: "diff-main-1",
  listeners: new Map<string, (event: { payload: unknown }) => unknown>(),
  // Delivers an event to the window listening for it: the test's two windows use distinct events.
  emit: vi.fn(async (_target: string, event: string, payload: unknown) => {
    await tauri.listeners.get(event)?.({ payload });
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: tauri.label,
    listen: async (event: string, handler: (event: { payload: unknown }) => unknown) => {
      tauri.listeners.set(event, handler);
      return () => tauri.listeners.delete(event);
    },
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: tauri.emit }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

vi.mock("./backend", async (original) => {
  const module = await original<typeof import("./backend")>();
  return {
    ...module,
    ipcBackend: module.createMemoryBackend({ "/p/a.txt": "original\n", "/p/b.txt": "other\n", "/p/c.txt": "third\n" }),
  };
});

afterEach(() => useProject.setState({ settings: null }));

it("retains local changes when another comparison row is selected and saves before releasing document references", async () => {
  _resetLanguages();
  useProject.setState({ settings: { files: { autoSave: false } } as never });
  const documents = activateEmbeddedDocuments();
  const backend = ipcBackend as MemoryBackend;
  const first = await attachDocument("/p/a.txt");
  const view = new EditorView({ doc: first.text(), extensions: [first.extension] });
  try {
    view.dispatch({ changes: { from: 0, insert: "changed " } });
    view.destroy();
    first.release();
    const second = await attachDocument("/p/b.txt");
    const otherView = new EditorView({ doc: second.text(), extensions: [second.extension] });
    otherView.dispatch({ changes: { from: 0, insert: "pending " } });
    otherView.destroy();
    second.release();
    expect(documents.dirty()).toBe(true);
    expect(backend.files.get("/p/a.txt")).toBe("original\n");
    expect(backend.docs.size).toBe(2);
    await documents.savePaths(["/p/a.txt"]);
    expect(backend.files.get("/p/a.txt")).toBe("changed original\n");
    expect(backend.files.get("/p/b.txt")).toBe("other\n");
    expect(documents.dirty()).toBe(true);
    await documents.save();
    expect(backend.files.get("/p/b.txt")).toBe("pending other\n");
    expect(documents.dirty()).toBe(false);
  } finally {
    await documents.dispose();
  }
  expect(backend.docs.size).toBe(0);
});

async function editReadOnly(path: string) {
  const backend = ipcBackend as MemoryBackend;
  let readOnly: Parameters<NonNullable<MemoryBackend["onReadOnly"]>>[0] = () => {};
  backend.onReadOnly = (handler) => {
    readOnly = handler;
    return () => {};
  };
  const documents = activateEmbeddedDocuments();
  const doc = await attachDocument(path);
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  view.dispatch({ changes: { from: 0, insert: "mine " } });
  readOnly({ doc: doc.doc, readOnly: true });
  const release = async () => {
    delete backend.onReadOnly;
    view.destroy();
    doc.release();
    await documents.dispose();
  };
  return { documents, doc, readOnly, release };
}

it("hands changes to a file made read-only on disk to the project window, which keeps them after the comparison closes", async () => {
  _resetLanguages();
  const backend = ipcBackend as MemoryBackend;
  const project = new DocumentManager(backend, { settings: () => null, notify: () => {} });
  tauri.label = "main";
  let duringHandOff = () => {};
  const adopt = vi.fn(async (path: string, _doc: number) => {
    duringHandOff();
    return (await project.acquire(path)).doc;
  });
  const stop = installEmbeddedDocumentHost(adopt);
  await vi.waitFor(() => expect(tauri.listeners.has("openidea://documents/adopt")).toBe(true));
  // Only this project window's own auxiliary windows are served.
  await tauri.listeners.get("openidea://documents/adopt")!({
    payload: { id: "x", label: "diff-project-2-1", paths: ["/p/a.txt"], docs: [1] },
  });
  expect(adopt).not.toHaveBeenCalled();
  tauri.label = "diff-main-1";
  const { documents, doc, readOnly, release } = await editReadOnly("/p/a.txt");
  const typed = await attachDocument("/p/b.txt");
  const typedView = new EditorView({ doc: typed.text(), extensions: [typed.extension] });
  const other = await attachDocument("/p/c.txt");
  const otherView = new EditorView({ doc: other.text(), extensions: [other.extension] });
  try {
    const before = { a: backend.files.get("/p/a.txt"), b: backend.files.get("/p/b.txt") };
    otherView.dispatch({ changes: { from: 0, insert: "also " } });
    // Typed in a writable file while the project window answers: a later save writes it.
    duringHandOff = () => typedView.dispatch({ changes: { from: 0, insert: "typed " } });
    let saves = 0;
    await documents.saveAndHandOff("main", true, async () => {
      // c.txt turns read-only right before the first closing save, so the save skips it.
      if (saves++ === 0) readOnly({ doc: other.doc, readOnly: true });
    });
    expect(adopt.mock.calls).toEqual([
      ["/p/a.txt", doc.doc],
      ["/p/c.txt", other.doc],
    ]);
    expect(backend.files.get("/p/b.txt")).toBe(`typed typed ${before.b}`);
    // A later close hands its documents over again: the project window may have let go of them.
    duringHandOff = () => {};
    await documents.saveAndHandOff("main", true);
    expect(adopt).toHaveBeenCalledTimes(4);
    typedView.destroy();
    typed.release();
    otherView.destroy();
    other.release();
    await release();
    const kept = project.get("/p/a.txt")!;
    expect(kept.doc).toBe(doc.doc);
    expect(kept.getMeta().dirty).toBe(true);
    expect(backend.docs.get(doc.doc)?.text).toBe(`mine ${before.a}`);
    expect(backend.files.get("/p/a.txt")).toBe(before.a);
  } finally {
    stop();
    await Promise.all([...project.byId.values()].map((model) => backend.close(model.doc)));
    tauri.label = "diff-main-1";
  }
});

it("keeps the documents when the project window does not take them", async () => {
  _resetLanguages();
  tauri.label = "main";
  const adopt = vi.fn<(path: string, doc: number) => Promise<number>>();
  const stop = installEmbeddedDocumentHost(adopt);
  tauri.label = "diff-main-1";
  const { documents, doc, release } = await editReadOnly("/p/a.txt");
  const writable = await attachDocument("/p/b.txt");
  const view = new EditorView({ doc: writable.text(), extensions: [writable.extension] });
  try {
    await vi.waitFor(() => expect(tauri.listeners.has("openidea://documents/adopt")).toBe(true));
    const before = (ipcBackend as MemoryBackend).files.get("/p/b.txt");
    view.dispatch({ changes: { from: 0, insert: "kept " } });
    adopt.mockRejectedValueOnce(new Error("Cannot open"));
    await expect(documents.saveAndHandOff("main", true)).rejects.toThrow("Cannot open");
    // Writable files are saved first, as on a close without a handoff.
    expect((ipcBackend as MemoryBackend).files.get("/p/b.txt")).toBe(`kept ${before}`);
    // An answer for another document is no handoff.
    adopt.mockResolvedValueOnce(doc.doc + 1000);
    await expect(documents.saveAndHandOff("main", true)).rejects.toThrow("File is read-only: /p/a.txt");
    expect(documents.dirty()).toBe(true);
  } finally {
    view.destroy();
    writable.release();
    stop();
    await release();
  }
});

it("does not release text typed while the closing window's last save was written", async () => {
  _resetLanguages();
  const documents = activateEmbeddedDocuments();
  const backend = ipcBackend as MemoryBackend;
  const doc = await attachDocument("/p/a.txt");
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  const save = backend.save;
  try {
    view.dispatch({ changes: { from: 0, insert: "first " } });
    let typed = false;
    backend.save = async (...args) => {
      const saved = await save.apply(backend, args);
      if (!typed) {
        typed = true;
        view.dispatch({ changes: { from: 0, insert: "second " } });
      }
      return saved;
    };
    // The caller releases the documents once this resolves: nothing typed may still be unsaved.
    await documents.saveAndHandOff("main", true);
    expect(backend.files.get("/p/a.txt")).toContain("second first ");
    expect(documents.dirty()).toBe(false);
  } finally {
    backend.save = save;
    view.destroy();
    doc.release();
    await documents.dispose();
  }
});

it("does not release text typed during the last save that the backend has not acknowledged yet", async () => {
  _resetLanguages();
  const documents = activateEmbeddedDocuments();
  const backend = ipcBackend as MemoryBackend;
  const doc = await attachDocument("/p/a.txt");
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  const save = backend.save;
  try {
    view.dispatch({ changes: { from: 0, insert: "first " } });
    let typed = false;
    backend.save = async (...args) => {
      const saved = await save.apply(backend, args);
      if (!typed) {
        typed = true;
        // Still on its way to the backend when the save returns.
        backend.latency = 20;
        view.dispatch({ changes: { from: 0, insert: "second " } });
      }
      return saved;
    };
    await documents.saveAndHandOff("main", true);
    expect(backend.files.get("/p/a.txt")).toContain("second first ");
    expect(documents.dirty()).toBe(false);
  } finally {
    backend.save = save;
    backend.latency = 0;
    view.destroy();
    doc.release();
    await documents.dispose();
  }
});

it("closes after saving a file open under two paths, though the other path's document lags behind", async () => {
  _resetLanguages();
  const documents = activateEmbeddedDocuments();
  const backend = ipcBackend as MemoryBackend;
  const open = backend.open;
  // A symbolic link: the backend serves both paths from one document.
  backend.open = (path) => open.call(backend, path === "/p/link.txt" ? "/p/c.txt" : path);
  const real = await attachDocument("/p/c.txt");
  const link = await attachDocument("/p/link.txt");
  const view = new EditorView({ doc: link.text(), extensions: [link.extension] });
  try {
    expect(link.doc).toBe(real.doc);
    view.dispatch({ changes: { from: 0, insert: "linked " } });
    await documents.saveAndHandOff("main", true);
    expect(backend.files.get("/p/c.txt")).toBe("linked third\n");
  } finally {
    backend.open = open;
    view.destroy();
    link.release();
    real.release();
    await documents.dispose();
  }
});

it("releases a pending alias that answers during comparison window disposal", async () => {
  _resetLanguages();
  const documents = activateEmbeddedDocuments();
  const backend = ipcBackend as MemoryBackend;
  const first = await attachDocument("/p/a.txt");
  let resume!: () => void;
  const closing = new Promise<void>((resolve) => (resume = resolve));
  const open = backend.open.bind(backend);
  const close = backend.close.bind(backend);
  const request = vi.spyOn(backend, "open").mockImplementationOnce(async () => {
    const info = await open("/p/a.txt");
    await closing;
    return info;
  });
  const release = vi.spyOn(backend, "close").mockImplementationOnce(async (id) => {
    // The model is disposed but still in the registry until close answers.
    resume();
    await close(id);
  });
  try {
    const pending = Promise.allSettled([attachDocument("/p/link.txt")]);
    await documents.dispose();
    expect((await pending)[0].status).toBe("rejected");
    expect(backend.docs.has(first.doc)).toBe(false);
  } finally {
    first.release();
    request.mockRestore();
    release.mockRestore();
  }
});

it("does not save another window's edits that arrive while the closing window saves", async () => {
  _resetLanguages();
  const documents = activateEmbeddedDocuments();
  const backend = ipcBackend as MemoryBackend;
  const shared = await attachDocument("/p/b.txt");
  const doc = await attachDocument("/p/a.txt");
  const view = new EditorView({ doc: doc.text(), extensions: [doc.extension] });
  const save = backend.save;
  try {
    view.dispatch({ changes: { from: 0, insert: "mine " } });
    let patched = false;
    backend.save = async (...args) => {
      const saved = await save.apply(backend, args);
      if (!patched) {
        patched = true;
        backend.patch(shared.doc, [{ from: 0, to: 0, insert: "theirs " }]);
      }
      return saved;
    };
    const before = backend.files.get("/p/b.txt");
    await documents.saveAndHandOff("main", true);
    expect(backend.files.get("/p/b.txt")).toBe(before);
  } finally {
    backend.save = save;
    view.destroy();
    doc.release();
    shared.release();
    await documents.dispose();
  }
});

/** A project window adopting what the comparison window hands off, and a comparison with a.txt and b.txt edited. */
async function editConflicting() {
  const backend = ipcBackend as MemoryBackend;
  const project = new DocumentManager(backend, { settings: () => null, notify: () => {} });
  tauri.label = "main";
  const adopt = vi.fn(async (path: string, _doc: number) => (await project.acquire(path)).doc);
  const stop = installEmbeddedDocumentHost(adopt);
  tauri.label = "diff-main-1";
  await vi.waitFor(() => expect(tauri.listeners.has("openidea://documents/adopt")).toBe(true));
  const documents = activateEmbeddedDocuments();
  const a = await attachDocument("/p/a.txt");
  const aView = new EditorView({ doc: a.text(), extensions: [a.extension] });
  const b = await attachDocument("/p/b.txt");
  const bView = new EditorView({ doc: b.text(), extensions: [b.extension] });
  const before = { a: backend.files.get("/p/a.txt")!, b: backend.files.get("/p/b.txt")! };
  aView.dispatch({ changes: { from: 0, insert: "mine " } });
  bView.dispatch({ changes: { from: 0, insert: "mine " } });
  const write = backend.save.bind(backend);
  const release = async () => {
    delete backend.autosave;
    aView.destroy();
    bView.destroy();
    a.release();
    b.release();
    await documents.dispose();
    stop();
  };
  const closeProject = () => Promise.all([...project.byId.values()].map((model) => backend.close(model.doc)));
  return { closeProject, backend, project, adopt, documents, a, aView, before, write, release };
}

it("hands a file changed on disk since it was edited to the project window instead of saving over it, with autosave on", async () => {
  _resetLanguages();
  const { closeProject, backend, project, adopt, documents, a, before, write, release } = await editConflicting();
  // The backend's autosave refuses a file changed on disk after the buffer was edited.
  backend.autosave = vi.fn(async (doc) => doc !== a.doc && (await write(doc), true));
  let released = false;
  try {
    await documents.saveAndHandOff("main", true);
    expect(backend.files.get("/p/a.txt")).toBe(before.a);
    expect(backend.files.get("/p/b.txt")).toBe(`mine ${before.b}`);
    expect(adopt.mock.calls).toEqual([["/p/a.txt", a.doc]]);
    await release();
    released = true;
    const kept = project.get("/p/a.txt")!;
    expect(kept.getMeta().dirty).toBe(true);
    expect(backend.docs.get(a.doc)?.text).toBe(`mine ${before.a}`);
  } finally {
    if (!released) await release();
    await closeProject();
  }
});

it("keeps a file changed on disk in the window when the project window does not take it, with autosave on", async () => {
  _resetLanguages();
  const { closeProject, backend, adopt, documents, a, before, write, release } = await editConflicting();
  backend.autosave = vi.fn(async (doc) => doc !== a.doc && (await write(doc), true));
  try {
    // An answer for another document is no handoff.
    adopt.mockResolvedValueOnce(a.doc + 1000);
    await expect(documents.saveAndHandOff("main", true)).rejects.toThrow("/p/a.txt changed on disk");
    expect(backend.files.get("/p/a.txt")).toBe(before.a);
    expect(documents.dirty()).toBe(true);
  } finally {
    await release();
    await closeProject();
  }
});

it("saves over a file changed on disk when autosave is off and the close was confirmed", async () => {
  _resetLanguages();
  useProject.setState({ settings: { files: { autoSave: false } } as never });
  const { closeProject, backend, adopt, documents, a, before, write, release } = await editConflicting();
  backend.autosave = vi.fn(async (doc) => doc !== a.doc && (await write(doc), true));
  try {
    await documents.saveAndHandOff("main", false);
    expect(backend.files.get("/p/a.txt")).toBe(`mine ${before.a}`);
    expect(adopt).not.toHaveBeenCalled();
  } finally {
    await release();
    await closeProject();
  }
});

it("hands off text typed during the closing save when the file changed on disk meanwhile", async () => {
  _resetLanguages();
  const { closeProject, backend, project, adopt, documents, a, aView, before, write, release } =
    await editConflicting();
  let saves = 0;
  backend.autosave = vi.fn(async (doc) => {
    if (doc !== a.doc) return (await write(doc), true);
    if (saves++) return false;
    await write(doc);
    aView.dispatch({ changes: { from: 0, insert: "typed " } });
    return true;
  });
  let released = false;
  try {
    await documents.saveAndHandOff("main", true);
    expect(backend.files.get("/p/a.txt")).toBe(`mine ${before.a}`);
    expect(adopt.mock.calls).toEqual([["/p/a.txt", a.doc]]);
    await release();
    released = true;
    expect(project.get("/p/a.txt")!.getMeta().dirty).toBe(true);
    expect(backend.docs.get(a.doc)?.text).toBe(`typed mine ${before.a}`);
  } finally {
    if (!released) await release();
    await closeProject();
  }
});

it("leaves a shared file changed on disk alone when saving after a handoff, with autosave on", async () => {
  _resetLanguages();
  const { closeProject, backend, adopt, documents, a, write, release } = await editConflicting();
  const shared = await attachDocument("/p/c.txt");
  const before = backend.files.get("/p/c.txt");
  // Neither a.txt nor c.txt, which another window edits during the handoff, may be written over.
  backend.autosave = vi.fn(async (doc) => doc !== a.doc && doc !== shared.doc && (await write(doc), true));
  adopt.mockImplementationOnce(async () => {
    backend.patch(shared.doc, [{ from: 0, to: 0, insert: "theirs " }]);
    return a.doc;
  });
  try {
    await documents.saveAndHandOff("main", true);
    expect(adopt.mock.calls[0]).toEqual(["/p/a.txt", a.doc]);
    expect(backend.files.get("/p/c.txt")).toBe(before);
  } finally {
    shared.release();
    await release();
    await closeProject();
  }
});

it("reports a failed closing save only after the other files were written, with autosave on", async () => {
  _resetLanguages();
  const { closeProject, backend, documents, a, before, write, release } = await editConflicting();
  backend.autosave = vi.fn(async (doc) => {
    if (doc === a.doc) throw new Error("Disk full");
    await new Promise((resolve) => setTimeout(resolve, 20));
    return (await write(doc), true);
  });
  try {
    await expect(documents.saveAndHandOff("main", true)).rejects.toThrow("Disk full");
    expect(backend.files.get("/p/b.txt")).toBe(`mine ${before.b}`);
  } finally {
    await release();
    await closeProject();
  }
});
