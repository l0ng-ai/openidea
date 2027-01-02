import { afterEach, describe, expect, it, vi } from "vitest";
import type * as TauriCore from "@tauri-apps/api/core";
import { EditorState } from "@codemirror/state";
import type { IdeEvent, JupyterServer, NotebookSnapshot } from "@/bindings";
import { IpcError } from "@/platform/ipc";
import type * as Ipc from "@/platform/ipc";
import { useEditorDocuments } from "@/workbench/contributions";
import {
  caretAfterHistory,
  closeNotebook,
  markNotebookActive,
  NotebookSession,
  notebookBackend,
  notebookSession,
  notebookSessions,
} from "./session";

type KernelEvent = Extract<IdeEvent, { type: "notebookKernel" }>;
type FsEvent = Extract<IdeEvent, { type: "fsChanged" }>;
const kernelListeners = vi.hoisted(() => new Set<(event: KernelEvent) => void>());
const fsListeners = vi.hoisted(() => new Set<(event: FsEvent) => void>());
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof Ipc>();
  return {
    ...actual,
    onIdeEvent: (type: string, listener: (event: never) => void) => {
      const listeners = (type === "fsChanged" ? fsListeners : kernelListeners) as Set<(event: never) => void>;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof TauriCore>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));
afterEach(() => {
  kernelListeners.clear();
  fsListeners.clear();
});

function changedOnDisk(path: string) {
  for (const listener of fsListeners) listener({ type: "fsChanged", created: [], modified: [path], removed: [] });
}

function kernelFailure(message: string) {
  for (const listener of kernelListeners)
    listener({ type: "notebookKernel", id: "document-a", path: "/p/a.ipynb", state: "dead", message });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function snapshot(): NotebookSnapshot {
  return {
    id: "document-a",
    path: "/p/a.ipynb",
    version: 1,
    dirty: false,
    nbformat: 4,
    nbformatMinor: 5,
    metadata: {},
    canUndo: false,
    canRedo: false,
    cells: [
      {
        id: "cell-a",
        cellType: "code",
        source: "original",
        metadata: {},
        attachments: {},
        executionCount: null,
        outputs: [],
      },
    ],
  };
}
function model() {
  let document = snapshot();
  const backend: typeof notebookBackend = {
    ...notebookBackend,
    open: async () => structuredClone(document),
    get: async () => structuredClone(document),
    environments: async () => [[], null],
    servers: async () => [],
    close: async () => null,
    interrupt: async () => null,
    cancel: async () => {},
    edit: async (_id, version, edit) => {
      if (version !== document.version) throw new IpcError({ kind: "outOfSync", message: "The document changed" });
      if (edit.type !== "setSource") throw new Error("This regression model accepts source edits only");
      document = {
        ...document,
        version: document.version + 1,
        dirty: true,
        canUndo: true,
        cells: document.cells.map((cell) => (cell.id === edit.cell ? { ...cell, source: edit.source } : cell)),
      };
      return {
        version: document.version,
        dirty: document.dirty,
        canUndo: document.canUndo,
        canRedo: document.canRedo,
      };
    },
    save: async () => {
      document = { ...document, dirty: false };
      return structuredClone(document);
    },
    reload: async () => {
      document = snapshot();
      return structuredClone(document);
    },
    cellDocs: async () =>
      document.cells
        .filter((cell) => cell.cellType === "code")
        .map((cell, i) => ({ cell: cell.id, doc: 100 + i, uri: `vscode-notebook-cell:/p/a.ipynb#${cell.id}` })),
  };
  return {
    backend,
    read: () => document,
    replace: (next: NotebookSnapshot) => {
      document = next;
    },
  };
}

describe("shared notebook mutation session", () => {
  it("takes a change another program made on disk unless there are unsaved changes", async () => {
    const m = model();
    let onDisk: NotebookSnapshot | null = null;
    const reloadExternal = vi.fn(async () => {
      if (!onDisk || m.read().dirty) return null;
      m.replace(onDisk);
      onDisk = null;
      return structuredClone(m.read());
    });
    m.backend.reloadExternal = reloadExternal;
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();

    const external = snapshot();
    onDisk = { ...external, version: 2, cells: [{ ...external.cells[0]!, source: "ran in another editor" }] };
    changedOnDisk("/p/other.ipynb");
    expect(reloadExternal).not.toHaveBeenCalled();
    changedOnDisk("/p/a.ipynb");
    await vi.waitFor(() => expect(session.getState().snapshot?.cells[0]?.source).toBe("ran in another editor"));

    // Unsaved changes here: the file is left alone.
    session.edit({ type: "setSource", cell: "cell-a", source: "mine" });
    await session.settled();
    reloadExternal.mockClear();
    changedOnDisk("/p/a.ipynb");
    await Promise.resolve();
    expect(reloadExternal).not.toHaveBeenCalled();
    expect(session.getState().snapshot?.cells[0]?.source).toBe("mine");
  });

  type Cells = NotebookSnapshot["cells"];
  async function duringReload(base: string, disk: string | ((cells: Cells) => Cells)) {
    const m = model();
    const cell = { ...m.read().cells[0]!, source: base };
    const other = { ...cell, id: "cell-b", source: "other" };
    m.replace({ ...m.read(), cells: [cell, other] });
    const answer = deferred<void>();
    const started = deferred<void>();
    m.backend.reloadExternal = async () => {
      const cells =
        typeof disk === "string" ? [{ ...cell, source: disk }, other] : disk(structuredClone(m.read().cells));
      m.replace({ ...m.read(), version: 2, cells });
      const reloaded = structuredClone(m.read());
      started.resolve();
      await answer.promise;
      return reloaded;
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    changedOnDisk(session.path);
    await started.promise;
    let state = EditorState.create({ doc: base });
    const type = (from: number, insert: string, to = from) => {
      const tr = state.update({ changes: { from, to, insert } });
      state = tr.state;
      session.edit({ type: "setSource", cell: cell.id, source: state.doc.toString() });
    };
    return { m, session, type, answer };
  }

  it("keeps typing visible and holds Save until a reload of another cell answers", async () => {
    const { m, session, type, answer } = await duringReload("😀", (cells) => {
      cells[1]!.source = "on disk";
      return cells;
    });
    const edit = vi.spyOn(m.backend, "edit");
    type(2, "a");
    const saved = session.save();
    await Promise.resolve();
    type(3, "b");
    expect(session.cells()[0]!.source).toBe("😀ab");
    expect(edit).not.toHaveBeenCalled();
    answer.resolve();
    await saved;
    expect(m.read().cells.map((cell) => cell.source)).toEqual(["😀ab", "on disk"]);
    expect(session.isDirty()).toBe(false);
    await session.close();
  });

  it.each([
    ["separate lines", "a = 1\nb = 2", "a = 10\nb = 2", 11, 11, "!"],
    ["identical insertions", "x = 1", "x = 11", 4, 4, "1"],
    ["append", "x = 1\nwork()\n", "x = 10\nwork()\nwork()\n", 13, 13, "work()\n"],
    ["delete", "x = 1\nwork()\nwork()\n", "x = 10\nwork()\n", 13, 20, ""],
    ["delete without newline", "x = 1\nwork()\nwork()\n", "x = 10\nwork()\n", 13, 19, ""],
    ["paste over a selection", "x = 1\nwork()\n", "x = 10\nwork()\nwork()\n", 6, 12, "work()\nwork()"],
  ])("keeps the draft when both sides edit the same cell (%s)", async (_, base, disk, from, to, insert) => {
    const { m, session, type, answer } = await duringReload(base, disk);
    type(from, insert, to);
    const typed = base.slice(0, from) + insert + base.slice(to);
    answer.resolve();
    await expect(session.save()).rejects.toThrow("changed on disk");
    expect(m.read().cells[0]!.source).toBe(disk);
    expect(session.pendingSources()).toEqual([{ cell: "cell-a", source: typed }]);
    expect(session.isDirty()).toBe(true);
    await session.close();
  });

  it.each([
    ["removed", (cells: Cells) => cells.slice(1)],
    ["replaced", (cells: Cells) => [{ ...cells[0]!, id: "new" }, cells[1]!]],
    ["moved", (cells: Cells) => cells.reverse()],
    ["converted", (cells: Cells) => [{ ...cells[0]!, cellType: "markdown" }, cells[1]!]],
    ["executed", (cells: Cells) => [{ ...cells[0]!, executionCount: 1 }, cells[1]!]],
  ] as const)("retains the draft when the edited cell was %s on disk", async (_, change) => {
    const { m, session, type, answer } = await duringReload("original", change);
    const edit = vi.spyOn(m.backend, "edit");
    type(0, "unsaved", "original".length);
    answer.resolve();
    await expect(session.save()).rejects.toThrow("changed on disk");
    expect(session.pendingSources()).toEqual([{ cell: "cell-a", source: "unsaved" }]);
    expect(edit).not.toHaveBeenCalled();
    await session.close();
  });

  it("blocks a pending deletion of a cell edited on disk", async () => {
    const { m, session, answer } = await duringReload("original", "external");
    const edit = vi.spyOn(m.backend, "edit");
    session.edit({ type: "deleteCell", cell: "cell-a" });
    answer.resolve();
    await expect(session.save()).rejects.toThrow("changed on disk");
    expect(edit).not.toHaveBeenCalled();
    await session.close();
  });

  it("blocks the entire queue if a later draft conflicts", async () => {
    const { m, session, type, answer } = await duringReload("original", "external");
    const edit = vi.spyOn(m.backend, "edit");
    session.edit({ type: "setSource", cell: "cell-b", source: "first" });
    type(0, "second");
    answer.resolve();
    await expect(session.save()).rejects.toThrow("changed on disk");
    expect(edit).not.toHaveBeenCalled();
    expect(session.pendingSources()).toEqual([
      { cell: "cell-b", source: "first" },
      { cell: "cell-a", source: "secondoriginal" },
    ]);
    await session.close();
  });

  it("keeps an inserted cell and applies typing to the original cell by id", async () => {
    const { m, session, type, answer } = await duringReload("original", (cells) => [
      { ...cells[0]!, id: "new", source: "inserted" },
      ...cells,
    ]);
    type(8, "!");
    answer.resolve();
    await session.save();
    expect(m.read().cells.map((cell) => cell.source)).toEqual(["inserted", "original!", "other"]);
    await session.close();
  });

  it("retains overlapping edits as a conflict across Save and Retry until explicit discard", async () => {
    const { m, session, type, answer } = await duringReload("f(1, 1)", "g(1, 1, 1)");
    const save = vi.spyOn(m.backend, "save");
    type(6, ", 1");
    answer.resolve();
    await expect(session.save()).rejects.toThrow("changed on disk");
    expect(session.getState().error).toContain("changed on disk");
    expect(session.cells()[0]!.source).toBe("f(1, 1, 1)");
    type(10, "!");
    await expect(session.flush()).rejects.toThrow("changed on disk");
    expect(session.isDirty()).toBe(true);
    expect(session.pendingSources()).toEqual([{ cell: "cell-a", source: "f(1, 1, 1)!" }]);
    expect(save).not.toHaveBeenCalled();
    expect(m.read().cells[0]!.source).toBe("g(1, 1, 1)");
    // The editor can still offer Discard when closing the last tab.
    await session.prepareClose();
    expect(session.isDirty()).toBe(true);
    await expect(session.save()).rejects.toThrow("changed on disk");
    m.backend.reload = m.backend.get;
    await session.discard().finally(() => session.cancelClose());
    expect(session.getState().error).toBeNull();
    expect(session.cells()[0]!.source).toBe("g(1, 1, 1)");
    expect(session.isDirty()).toBe(false);
    session.edit({ type: "setSource", cell: "cell-a", source: "fresh edit" });
    await session.save();
    expect(m.read().cells[0]!.source).toBe("fresh edit");
    await session.close();
  });

  it("lists local interpreters without waiting for saved Jupyter servers", async () => {
    const m = model();
    let answer: (servers: JupyterServer[]) => void = () => {};
    m.backend.environments = async () => [[{ name: "Python 3.12", path: "/py" } as never], "/py"];
    m.backend.servers = () => new Promise((resolve) => (answer = resolve));
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    await vi.waitFor(() => expect(session.getState().environments).toHaveLength(1));
    expect(session.getState().servers).toEqual([]);
    answer([{ url: "http://h/", kernels: [{ name: "python3", displayName: "Python 3" }] }]);
    await vi.waitFor(() => expect(session.getState().servers).toHaveLength(1));
    await session.close();
  });

  it("fetches the code cells' language-server documents when the code cells change", async () => {
    const m = model();
    const cellDocs = vi.fn(m.backend.cellDocs);
    m.backend.cellDocs = cellDocs;
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    await vi.waitFor(() => expect(session.getState().cellDocs.get("cell-a")?.doc).toBe(100));
    expect(session.cellOfUri("vscode-notebook-cell:/p/a.ipynb#cell-a")).toBe("cell-a");
    expect(session.cellOfUri("vscode-notebook-cell:/p/a.ipynb#other")).toBeNull();

    // Typing keeps the same cells and the same documents: nothing is republished.
    session.edit({ type: "setSource", cell: "cell-a", source: "changed" });
    await session.settled();
    expect(m.read().cells[0]!.source).toBe("changed");
    expect(session.getState().cellDocs.get("cell-a")?.doc).toBe(100);

    const added = { ...m.read().cells[0]!, id: "cell-b", source: "" };
    m.replace({ ...m.read(), version: m.read().version + 1, cells: [...m.read().cells, added] });
    session.edit({ type: "setSource", cell: "cell-a", source: "again" });
    await session.settled();
    await vi.waitFor(() => expect(session.getState().cellDocs.get("cell-b")?.doc).toBe(101));
  });

  it("picks up a new DocId the backend hands the same cell", async () => {
    // A restarted language server, or a reopened notebook, gives a cell a new DocId while its
    // id and source stay the same. Keeping the old one made formatting answer
    // "DocId#N is not open".
    const m = model();
    let base = 100;
    const cellDocs = vi.fn(async () =>
      m
        .read()
        .cells.filter((cell) => cell.cellType === "code")
        .map((cell) => ({ cell: cell.id, doc: base, uri: `vscode-notebook-cell:/p/a.ipynb#${cell.id}` })),
    );
    m.backend.cellDocs = cellDocs;
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    await vi.waitFor(() => expect(session.getState().cellDocs.get("cell-a")?.doc).toBe(100));

    base = 200;
    session.edit({ type: "setSource", cell: "cell-a", source: "changed" });
    await session.settled();
    await vi.waitFor(() => expect(session.getState().cellDocs.get("cell-a")?.doc).toBe(200));
  });

  it("asks the editor to show a revealed location", () => {
    const session = new NotebookSession("/p/a.ipynb", model().backend, true);
    session.reveal("cell-a", { line: 1, col: 2 });
    const first = session.getState().reveal!;
    expect(first).toMatchObject({ cell: "cell-a", selection: { line: 1, col: 2 } });
    expect(session.selectedCell).toBe("cell-a");
    session.reveal("cell-a");
    expect(session.getState().reveal!.seq).toBeGreaterThan(first.seq);
  });

  it("reveals the nearest cell with an editor before or after a cell", async () => {
    const m = model();
    const cell = (id: string, cellType: string) => ({ ...m.read().cells[0]!, id, cellType });
    m.replace({
      ...m.read(),
      cells: [cell("a", "code"), cell("md", "markdown"), cell("raw", "raw"), cell("b", "code")],
    });
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    // A Markdown preview and a raw cell have no editor.
    expect(session.revealAdjacent("a", 1, 3)).toBe(true);
    expect(session.getState().reveal).toMatchObject({ cell: "b", selection: { line: 0, col: 3 }, align: "auto" });
    session.markdownEditing.add("md");
    expect(session.revealAdjacent("b", -1, 0)).toBe(true);
    expect(session.getState().reveal).toMatchObject({ cell: "md", selection: { col: 0 } });
    expect(session.getState().reveal!.selection!.line).toBeGreaterThan(1e6);
    expect(session.revealAdjacent("a", -1, 0)).toBe(false);
    expect(session.revealAdjacent("b", 1, 0)).toBe(false);
  });

  it("retires event listeners even when the backend project disappears during close", async () => {
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    const kernel = session.getState().kernel;
    const failure = new IpcError({ kind: "notFound", message: "The backend project was replaced" });
    m.backend.close = async () => {
      throw failure;
    };
    await expect(session.close()).rejects.toBe(failure);
    kernelFailure("Late failure from the retired kernel");
    expect(session.getState().error).toBeNull();
    expect(session.getState().kernel).toBe(kernel);
  });

  it("still releases the backend document when interrupting a running batch fails during close", async () => {
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    const running = deferred<NotebookSnapshot>();
    const retired = new IpcError({ kind: "notFound", message: "notebook project has closed" });
    const started = deferred<void>();
    m.backend.execute = () => {
      started.resolve();
      return running.promise;
    };
    m.backend.interrupt = async () => {
      running.reject(retired);
      throw retired;
    };
    const closed = vi.fn(async () => null);
    m.backend.close = closed;
    const execution = session.execute().catch(() => {});
    await started.promise;
    await session.close();
    await execution;
    expect(closed).toHaveBeenCalledWith("document-a");
  });

  it("retains rapid typing over an older acknowledgement and serializes the latest intent", async () => {
    const m = model();
    const started = deferred<void>();
    const release = deferred<void>();
    const edit = m.backend.edit;
    let first = true;
    m.backend.edit = async (...args) => {
      if (first) {
        first = false;
        started.resolve();
        await release.promise;
      }
      return edit(...args);
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "first" });
    await started.promise;
    session.edit({ type: "setSource", cell: "cell-a", source: "second" });
    session.edit({ type: "setSource", cell: "cell-a", source: "latest typing" });
    const visible: string[] = [];
    const unsubscribe = session.subscribe(() => visible.push(session.cells()[0]!.source));
    expect(session.cells()[0]!.source).toBe("latest typing");
    expect(session.isDirty()).toBe(true);
    release.resolve();
    await session.flush();
    expect(visible.every((source) => source === "latest typing")).toBe(true);
    expect(m.read().cells[0]!.source).toBe("latest typing");
    expect(m.read().version).toBe(3);
    await session.save();
    expect(session.isDirty()).toBe(false);
    unsubscribe();
    await session.close();
  });

  it("rebases stable-cell source intent over kernel run updates", async () => {
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    // The kernel also stores timestamps under metadata.execution.
    m.replace({
      ...snapshot(),
      version: 4,
      cells: [
        {
          ...snapshot().cells[0]!,
          executionCount: 1,
          metadata: { execution: { "iopub.status.busy": "2026-01-01T00:00:00Z" } },
          outputs: [{ type: "stream", text: "ran" }],
        },
      ],
    });
    session.edit({ type: "setSource", cell: "cell-a", source: "retained user intent" });
    await session.flush();
    expect(m.read().cells[0]!.source).toBe("retained user intent");
    expect(m.read().cells[0]!.executionCount).toBe(1);
    expect(m.read().cells[0]!.metadata).toEqual({ execution: { "iopub.status.busy": "2026-01-01T00:00:00Z" } });
    expect(session.getState().snapshot?.version).toBe(5);
    expect(session.getState().pending).toBe(0);
    await session.close();
  });

  it("raises the reload conflict instead of resending typing over a cell another window took", async () => {
    // Two windows of one project share one backend document; only the window whose
    // reloadExternal hands out the snapshot sees another program's change (#9968).
    const m = model();
    const reloadExternal = vi.fn(async () => {
      if (m.read().cells[0]!.source === "external") return null;
      const taken = {
        ...m.read(),
        version: m.read().version + 1,
        cells: m.read().cells.map((cell) => ({ ...cell, source: "external" })),
      };
      m.replace(taken);
      return structuredClone(taken);
    });
    m.backend.reloadExternal = reloadExternal;
    const first = new NotebookSession("/p/a.ipynb", m.backend, true);
    const second = new NotebookSession("/p/a.ipynb", m.backend, true);
    const edit = vi.spyOn(m.backend, "edit");
    await first.load();
    await second.load();
    changedOnDisk("/p/a.ipynb");
    await vi.waitFor(() => expect(first.cells()[0]!.source).toBe("external"));
    expect(second.cells()[0]!.source).toBe("original");
    // Typing in the stale window queues its stale text; the rebase must not resend it
    // over the taken change.
    second.edit({ type: "setSource", cell: "cell-a", source: "stale!" });
    await expect(second.flush()).rejects.toThrow("changed on disk");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(m.read().cells[0]!.source).toBe("external");
    expect(second.pendingSources()).toEqual([{ cell: "cell-a", source: "stale!" }]);
    expect(second.cells()[0]!.source).toBe("stale!");
    expect(second.isDirty()).toBe(true);
    await expect(second.save()).rejects.toThrow("changed on disk");
    expect(m.read().cells[0]!.source).toBe("external");
    // Only an explicit discard (reload from disk) clears the conflict.
    m.backend.reload = async () => structuredClone(m.read());
    await second.discard();
    expect(second.cells()[0]!.source).toBe("external");
    expect(second.isDirty()).toBe(false);
    expect(second.getState().error).toBeNull();
    await Promise.all([first.close(), second.close()]);
  });

  it("raises the reload conflict when the refetch shows the target cell deleted", async () => {
    // A deleted target is a changed target: `conflictsWithRebase` treats a missing
    // cell like a changed one, so typing into a cell another program removed also
    // raises the conflict instead of being resent.
    const m = model();
    const edit = vi.spyOn(m.backend, "edit");
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    m.replace({ ...snapshot(), version: 4, cells: [] });
    session.edit({ type: "setSource", cell: "cell-a", source: "typed into a gone cell" });
    await expect(session.flush()).rejects.toThrow("changed on disk");
    // The stale text was not resent and stays as a draft until an explicit discard.
    expect(edit).toHaveBeenCalledTimes(1);
    expect(m.read().cells).toHaveLength(0);
    expect(m.read().version).toBe(4);
    expect(session.pendingSources()).toEqual([{ cell: "cell-a", source: "typed into a gone cell" }]);
    expect(session.isDirty()).toBe(true);
    // Only an explicit discard (reload from disk) clears the conflict.
    m.backend.reload = async () => structuredClone(m.read());
    await session.discard();
    expect(session.isDirty()).toBe(false);
    expect(session.getState().error).toBeNull();
    await session.close();
  });

  it("still detects non-execution metadata changes when rebasing", async () => {
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    m.replace({ ...snapshot(), version: 2, cells: [{ ...snapshot().cells[0]!, metadata: { tags: ["keep"] } }] });
    session.edit({ type: "setSource", cell: "cell-a", source: "draft" });
    await expect(session.save()).rejects.toThrow("changed on disk");
    expect(m.read().cells[0]!.source).toBe("original");
    await session.close();
  });

  it("checks later queued sources before accepting a newer version for the first edit", async () => {
    const m = model();
    const cell = m.read().cells[0]!;
    m.replace({ ...m.read(), cells: [cell, { ...cell, id: "cell-b" }] });
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    const edit = vi.spyOn(m.backend, "edit");
    const save = vi.spyOn(m.backend, "save");
    m.replace({ ...m.read(), version: 2, cells: [{ ...cell, source: "newer" }, m.read().cells[1]!] });
    session.edit({ type: "setSource", cell: "cell-b", source: "unrelated" });
    session.edit({ type: "setSource", cell: "cell-a", source: "stale" });
    await expect(session.save()).rejects.toThrow("changed on disk");
    await session.prepareClose();
    expect(session.isDirty()).toBe(true);
    await expect(session.save()).rejects.toThrow("changed on disk");
    session.cancelClose();
    await expect(session.flush()).rejects.toThrow("changed on disk");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(m.read().cells.map((c) => c.source)).toEqual(["newer", "original"]);
    expect(session.cells().map((c) => c.source)).toEqual(["stale", "unrelated"]);
    await session.close();
  });

  it("discards only the stale draft on close while another window has unsaved typing", async () => {
    const m = model();
    const first = new NotebookSession("/p/a.ipynb", m.backend, true);
    const second = new NotebookSession("/p/a.ipynb", m.backend, true);
    await first.load();
    await second.load();
    first.edit({ type: "setSource", cell: "cell-a", source: "unsaved" });
    await first.flush();
    second.edit({ type: "setSource", cell: "cell-a", source: "stale" });
    await second.prepareClose();
    await expect(second.save()).rejects.toThrow("changed on disk");
    await second.discard();
    await second.close();
    expect(m.read().dirty).toBe(true);
    await first.save();
    expect(m.read().cells[0]!.source).toBe("unsaved");
    await first.close();
  });

  it("orders typing after an in-flight undo so its response cannot overwrite the new source", async () => {
    const m = model();
    const started = deferred<void>();
    const release = deferred<void>();
    m.backend.undo = async () => {
      started.resolve();
      await release.promise;
      const current = m.read();
      const undone = {
        ...current,
        version: current.version + 1,
        canRedo: true,
        cells: current.cells.map((cell) => ({ ...cell, source: "original" })),
      };
      m.replace(undone);
      return structuredClone(undone);
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "before undo" });
    const undo = session.undo();
    session.edit({ type: "setSource", cell: "cell-a", source: "immediately after undo" });
    await started.promise;
    session.edit({ type: "setSource", cell: "cell-a", source: "typing after undo" });
    expect(session.cells()[0]!.source).toBe("typing after undo");
    release.resolve();
    await undo;
    await session.flush();
    expect(m.read().cells[0]!.source).toBe("typing after undo");
    expect(session.cells()[0]!.source).toBe("typing after undo");
    expect(m.read().version).toBe(4);
    await session.close();
  });

  it("keeps failed and subsequent source visible/dirty until an explicit retry succeeds", async () => {
    const m = model();
    const edit = m.backend.edit;
    let unavailable = true;
    m.backend.edit = async (...args) => {
      if (unavailable) throw new Error("Backend disconnected");
      return edit(...args);
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "unsent draft" });
    await expect(session.flush()).rejects.toThrow("Backend disconnected");
    session.edit({ type: "setSource", cell: "cell-a", source: "more typing after failure" });
    expect(session.cells()[0]!.source).toBe("more typing after failure");
    expect(session.pendingSources()).toEqual([{ cell: "cell-a", source: "more typing after failure" }]);
    expect(session.isDirty()).toBe(true);
    expect(m.read().cells[0]!.source).toBe("original");
    unavailable = false;
    await session.save();
    expect(m.read().cells[0]!.source).toBe("more typing after failure");
    expect(session.isDirty()).toBe(false);
    await session.close();
  });

  it("freezes edit admission during a close decision and resumes only after cancellation", async () => {
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "checkpoint" });
    await session.prepareClose();
    session.edit({ type: "setSource", cell: "cell-a", source: "must not enter closing document" });
    expect(session.cells()[0]!.source).toBe("checkpoint");
    session.cancelClose();
    session.edit({ type: "setSource", cell: "cell-a", source: "resumed" });
    await session.flush();
    expect(m.read().cells[0]!.source).toBe("resumed");
    await session.close();
  });

  it("retains a kernel failure arriving before a late source acknowledgement and subsequent undo", async () => {
    const m = model();
    const started = deferred<void>();
    const release = deferred<void>();
    const edit = m.backend.edit;
    m.backend.edit = async (...args) => {
      started.resolve();
      await release.promise;
      return edit(...args);
    };
    m.backend.undo = async () => {
      const current = m.read();
      const undone = {
        ...current,
        version: current.version + 1,
        cells: current.cells.map((cell) => ({ ...cell, source: "original" })),
      };
      m.replace(undone);
      return structuredClone(undone);
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "pending draft" });
    await started.promise;
    const failure = "Kernel process exited";
    kernelFailure(failure);
    release.resolve();
    await session.flush();
    expect(session.cells()[0]!.source).toBe("pending draft");
    expect(session.getState().pending).toBe(0);
    expect(session.getState().error).toBe(failure);
    await session.undo();
    expect(session.cells()[0]!.source).toBe("original");
    expect(session.getState().error).toBe(failure);
    await session.close();
  });

  it("retains an external save conflict through editing until save succeeds", async () => {
    const m = model();
    const save = m.backend.save;
    const conflict = new Error("File changed on disk");
    m.backend.save = async () => {
      throw conflict;
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    await expect(session.save()).rejects.toBe(conflict);
    session.report(conflict); // The editor's promise catch must preserve ownership.
    session.edit({ type: "setSource", cell: "cell-a", source: "draft after conflict" });
    await session.flush();
    expect(m.read().cells[0]!.source).toBe("draft after conflict");
    expect(session.isDirty()).toBe(true);
    expect(session.getState().error).toBe(conflict.message);
    m.backend.save = save;
    await session.save();
    expect(session.isDirty()).toBe(false);
    expect(session.getState().error).toBeNull();
    await session.close();
  });

  it("clears a recovered mutation failure on source retry without requiring save", async () => {
    const m = model();
    const edit = m.backend.edit;
    const failure = new Error("Edit transport unavailable");
    m.backend.edit = async () => {
      throw failure;
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "retained draft" });
    await expect(session.save()).rejects.toBe(failure);
    session.report(failure);
    expect(session.getState().error).toBe(failure.message);
    expect(session.getState().pending).toBe(1);
    expect(session.cells()[0]!.source).toBe("retained draft");
    m.backend.edit = edit;
    await session.flush();
    expect(m.read().cells[0]!.source).toBe("retained draft");
    expect(session.getState().pending).toBe(0);
    expect(session.isDirty()).toBe(true);
    expect(session.getState().error).toBeNull();
    await session.close();
  });

  it("reveals a retained save conflict after a newer mutation failure recovers", async () => {
    const m = model();
    const conflict = new Error("External save conflict");
    m.backend.save = async () => {
      throw conflict;
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    await expect(session.save()).rejects.toBe(conflict);
    const edit = m.backend.edit;
    const mutation = new Error("Edit rejected");
    m.backend.edit = async () => {
      throw mutation;
    };
    session.edit({ type: "setSource", cell: "cell-a", source: "draft" });
    await expect(session.flush()).rejects.toBe(mutation);
    expect(session.getState().error).toBe(mutation.message);
    m.backend.edit = edit;
    await session.flush();
    expect(session.cells()[0]!.source).toBe("draft");
    expect(session.getState().error).toBe(conflict.message);
    await session.close();
  });

  it("retains execution failure across editing and save, then clears it after successful execution", async () => {
    const m = model();
    const failure = new Error("Selected interpreter lacks ipykernel");
    m.backend.execute = async () => {
      throw failure;
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    await expect(session.execute()).rejects.toBe(failure);
    session.report(failure);
    session.edit({ type: "setSource", cell: "cell-a", source: "print(42)" });
    await session.save();
    expect(m.read().cells[0]!.source).toBe("print(42)");
    expect(session.getState().error).toBe(failure.message);
    m.backend.execute = async () => structuredClone(m.read());
    await session.execute();
    expect(session.getState().running).toBe(false);
    expect(session.getState().error).toBeNull();
    await session.close();
  });

  it("recovers kernel failure on restart without erasing a save conflict", async () => {
    const m = model();
    const conflict = new Error("External save conflict");
    m.backend.save = async () => {
      throw conflict;
    };
    m.backend.restart = async () => structuredClone(m.read());
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    await expect(session.save()).rejects.toBe(conflict);
    kernelFailure("Kernel died");
    await session.restart();
    expect(session.getState().kernel).toBe("idle");
    expect(session.getState().frozen).toBe(false);
    expect(session.getState().error).toBe(conflict.message);
    await session.close();
  });

  it("retains environment discovery failure through editing, save, execution and restart until discovery recovers", async () => {
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    const environments = m.backend.environments;
    const failure = new Error("Environment discovery unavailable");
    m.backend.environments = async () => {
      throw failure;
    };
    await session.detectEnvironments();
    session.edit({ type: "setSource", cell: "cell-a", source: "draft" });
    await session.save();
    m.backend.execute = async () => structuredClone(m.read());
    await session.execute();
    m.backend.restart = async () => structuredClone(m.read());
    await session.restart();
    expect(session.getState().error).toBe(failure.message);
    m.backend.environments = environments;
    await session.detectEnvironments();
    expect(session.getState().error).toBeNull();
    await session.close();
  });

  it("recovers reload and document failures after discard without clearing a kernel failure", async () => {
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    const conflict = new Error("External save conflict");
    m.backend.save = async () => {
      throw conflict;
    };
    await expect(session.save()).rejects.toBe(conflict);
    const edit = m.backend.edit;
    m.backend.edit = async () => {
      throw new Error("Edit unavailable");
    };
    session.edit({ type: "setSource", cell: "cell-a", source: "discarded draft" });
    await expect(session.flush()).rejects.toThrow("Edit unavailable");
    const reload = m.backend.reload;
    const failure = new Error("Reload unavailable");
    m.backend.reload = async () => {
      throw failure;
    };
    await expect(session.discard()).rejects.toBe(failure);
    session.report(failure);
    kernelFailure("Kernel is still dead");
    m.backend.reload = reload;
    m.backend.edit = edit;
    await session.discard();
    expect(session.cells()[0]!.source).toBe("original");
    expect(session.getState().pending).toBe(0);
    expect(session.isDirty()).toBe(false);
    expect(session.getState().error).toBe("Kernel is still dead");
    session.cancelClose();
    m.backend.restart = async () => structuredClone(m.read());
    await session.restart();
    expect(session.getState().error).toBeNull();
    await session.close();
  });

  it("retains restart failure across editing and clears it only after a successful restart", async () => {
    const m = model();
    const failure = new Error("Kernel restart failed");
    m.backend.restart = async () => {
      throw failure;
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    await expect(session.restart()).rejects.toBe(failure);
    session.report(failure);
    expect(session.getState().frozen).toBe(false);
    session.edit({ type: "setSource", cell: "cell-a", source: "editable after failed restart" });
    await session.flush();
    expect(session.cells()[0]!.source).toBe("editable after failed restart");
    expect(session.getState().error).toBe(failure.message);
    m.backend.restart = async () => structuredClone(m.read());
    await session.restart();
    expect(session.getState().error).toBeNull();
    await session.close();
  });

  it("keeps cell outputs when a source edit is acknowledged without a snapshot", async () => {
    const m = model();
    const outputs = [{ output_type: "display_data", data: { "image/png": "abc" }, metadata: {} }];
    m.replace({
      ...snapshot(),
      cells: [{ ...snapshot().cells[0]!, outputs, executionCount: 1 }],
    });
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "typed" });
    await session.settled();
    expect(session.getState().snapshot?.cells[0]?.source).toBe("typed");
    expect(session.getState().snapshot?.cells[0]?.outputs).toEqual(outputs);
    expect(session.getState().snapshot?.version).toBe(2);
    expect(session.getState().snapshot?.canUndo).toBe(true);
    await session.close();
  });

  it("refetches outputs when a source acknowledgement version moved because a cell ran", async () => {
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    m.backend.edit = async (_id, _version, edit) => {
      if (edit.type !== "setSource") throw new Error("expected a source edit");
      m.replace({
        ...m.read(),
        version: 4,
        dirty: true,
        canUndo: true,
        cells: [
          {
            ...m.read().cells[0]!,
            source: edit.source,
            executionCount: 1,
            outputs: [{ output_type: "stream", name: "stdout", text: "ran\n" }],
          },
        ],
      });
      return { version: 4, dirty: true, canUndo: true, canRedo: false };
    };
    session.edit({ type: "setSource", cell: "cell-a", source: "typed while running" });
    await session.settled();
    expect(session.getState().snapshot?.version).toBe(4);
    expect(session.getState().snapshot?.cells[0]?.source).toBe("typed while running");
    expect(session.getState().snapshot?.cells[0]?.outputs).toEqual([
      { output_type: "stream", name: "stdout", text: "ran\n" },
    ]);
    await session.close();
  });
});

describe("caretAfterHistory", () => {
  it("goes to the end of the text the history step changed", () => {
    // Undo of typing: the inserted text is gone, the caret sits where it was.
    expect(caretAfterHistory("a = 1\nb = 22\n", "a = 1\nb = 2\n", 0)).toEqual({ line: 1, col: 5 });
    // Redo of typing: the caret follows the re-inserted text.
    expect(caretAfterHistory("a = 1\n", "a = 1\nprint(a)\n", 0)).toEqual({ line: 2, col: 0 });
    expect(caretAfterHistory("x\n", "x = 10\n", 0)).toEqual({ line: 0, col: 6 });
  });

  it("keeps the old caret when the cell did not change", () => {
    expect(caretAfterHistory("abc\ndef", "abc\ndef", 6)).toEqual({ line: 1, col: 2 });
  });
});

describe("undo and redo keep the focused cell's caret", () => {
  /** A backend whose history responses set every cell's source back to the original. */
  function historyModel(direction: "undo" | "redo") {
    const m = model();
    m.backend[direction] = async () => {
      const current = m.read();
      const reverted = {
        ...current,
        version: current.version + 1,
        canRedo: true,
        cells: current.cells.map((cell) => ({ ...cell, source: "original" })),
      };
      m.replace(reverted);
      return structuredClone(reverted);
    };
    return m;
  }

  it("reveals the undone change in the focused cell after an undo", async () => {
    const m = historyModel("undo");
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "original + typed" });
    await session.settled();
    // The caret had moved to the start; undo removes " + typed", so it goes where that was.
    session.focusedCell = "cell-a";
    session.editors.set("cell-a", EditorState.create({ doc: "original + typed", selection: { anchor: 0 } }));
    await session.undo();
    expect(session.getState().reveal).toMatchObject({
      cell: "cell-a",
      selection: { line: 0, col: 8 },
      align: "auto",
    });
    await session.close();
  });

  it("reveals the focused cell's caret after a redo", async () => {
    const m = historyModel("redo");
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.focusedCell = "cell-a";
    session.editors.set("cell-a", EditorState.create({ doc: "original", selection: { anchor: 4 } }));
    await session.redo();
    expect(session.getState().reveal).toMatchObject({ cell: "cell-a", selection: { line: 0, col: 4 } });
    await session.close();
  });

  it("does not reveal a location when no cell editor is focused", async () => {
    const m = historyModel("undo");
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.edit({ type: "setSource", cell: "cell-a", source: "typed text" });
    await session.settled();
    await session.undo();
    expect(session.getState().reveal).toBeNull();
    await session.close();
  });

  it("skips the caret restore when the undo removes the focused cell", async () => {
    const m = historyModel("undo");
    m.backend.undo = async () => {
      const current = m.read();
      const emptied = { ...current, version: current.version + 1, cells: [] };
      m.replace(emptied);
      return structuredClone(emptied);
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.focusedCell = "cell-a";
    session.editors.set("cell-a", EditorState.create({ doc: "typed text", selection: { anchor: 6 } }));
    await session.undo();
    expect(session.getState().reveal).toBeNull();
    await session.close();
  });

  it("skips the caret restore when the focused cell lost its editor", async () => {
    const m = historyModel("undo");
    m.backend.undo = async () => {
      const current = m.read();
      const markdown = { ...current.cells[0]!, cellType: "markdown" as const };
      const converted = { ...current, version: current.version + 1, cells: [markdown] };
      m.replace(converted);
      return structuredClone(converted);
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    session.focusedCell = "cell-a";
    session.editors.set("cell-a", EditorState.create({ doc: "typed text", selection: { anchor: 6 } }));
    await session.undo();
    expect(session.getState().reveal).toBeNull();
    await session.close();
  });
});

describe("notebookSessions", () => {
  it("ends with the notebook made active last", async () => {
    const [a, b] = ["/p/a.ipynb", "/p/b.ipynb"];
    notebookSession(a);
    notebookSession(b);
    markNotebookActive(a);
    markNotebookActive("/p/unopened.ipynb");
    expect([...notebookSessions()].map((s) => s.path)).toEqual([b, a]);
    await Promise.all([closeNotebook(a), closeNotebook(b)]);
  });
});

describe("notebook run progress", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function running() {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
    const m = model();
    const first = m.read().cells[0]!;
    m.replace({ ...m.read(), cells: [first, { ...first, id: "cell-b" }] });
    const done = deferred<NotebookSnapshot>();
    const started = deferred<{ onmessage: (event: unknown) => void }>();
    m.backend.execute = (_id, _cells, _python, _request, channel) => {
      started.resolve(channel as never);
      return done.promise;
    };
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    const execution = session.execute().catch(() => {});
    const channel = await started.promise;
    const send = (cell: string, key: string, status?: string) => {
      channel.onmessage({
        id: "document-a",
        cell,
        kind: "execution_timing",
        version: 1,
        changedCells: [cell],
        content: { key, date: "2026-01-01T00:00:00Z", status },
      });
    };
    const emit = (event: Record<string, unknown>) => {
      channel.onmessage({
        id: "document-a",
        version: 1,
        changedCells: [],
        content: {},
        ...event,
      });
    };
    const paint = () => frames.splice(0).forEach((frame) => frame(0));
    const finish = async () => {
      done.resolve(m.read());
      await execution;
    };
    const state = () => ({
      executing: session.getState().executing?.cell ?? null,
      queued: [...session.getState().queued],
    });
    return { session, backend: m.backend, send, emit, paint, finish, state };
  }

  it("queues every cell, then marks the one the kernel is busy with", async () => {
    const run = await running();
    expect(run.state()).toEqual({ executing: null, queued: ["cell-a", "cell-b"] });
    run.send("cell-a", "iopub.status.busy");
    run.paint();
    expect(run.state()).toEqual({ executing: "cell-a", queued: ["cell-b"] });
    run.send("cell-a", "shell.execute_reply");
    run.paint();
    expect(run.state()).toEqual({ executing: null, queued: ["cell-b"] });
    run.send("cell-b", "iopub.status.busy");
    run.paint();
    expect(run.state()).toEqual({ executing: "cell-b", queued: [] });
    await run.finish();
    expect(run.state()).toEqual({ executing: null, queued: [] });
  });

  it("keeps each reply's status for the cell that got it", async () => {
    const run = await running();
    run.send("cell-a", "shell.execute_reply", "ok");
    run.send("cell-b", "shell.execute_reply", "aborted");
    expect([...run.session.replies].map(([cell, reply]) => [cell, reply.ok])).toEqual([
      ["cell-a", true],
      ["cell-b", false],
    ]);
    await run.finish();
  });

  it("records output truncation before the buffer and clears it when the cell starts again", async () => {
    const run = await running();
    run.emit({ cell: "cell-a", kind: "output_truncated", content: { reason: "messages" } });
    expect(run.session.truncated.has("cell-a")).toBe(true);
    expect(run.session.truncated.has("cell-b")).toBe(false);
    for (let i = 0; i < 300; i++) {
      run.emit({ cell: "cell-b", kind: "stream", content: { name: "stdout", text: `${i}\n` } });
    }
    run.emit({ cell: "cell-b", kind: "output_truncated", content: { reason: "bytes" } });
    expect(run.session.truncated.has("cell-b")).toBe(true);
    expect(run.session.truncated.has("cell-a")).toBe(true);
    run.send("cell-a", "iopub.status.busy");
    expect(run.session.truncated.has("cell-a")).toBe(false);
    expect(run.session.truncated.has("cell-b")).toBe(true);
    run.send("cell-b", "iopub.status.busy");
    expect(run.session.truncated.has("cell-b")).toBe(false);
    await run.finish();
  });

  it("drops queued cells on interrupt and ignores a frame left over after the run", async () => {
    const run = await running();
    run.send("cell-a", "iopub.status.busy");
    await run.session.interrupt();
    expect(run.state().queued).toEqual([]);
    await run.finish();
    run.paint();
    expect(run.state()).toEqual({ executing: null, queued: [] });
  });

  it("reduces a frame's stream events into one snapshot for both cells", async () => {
    const run = await running();
    const get = vi.spyOn(run.backend, "get");
    const stream = (cell: string, version: number, text: string) =>
      run.emit({
        cell,
        kind: "stream",
        version,
        dirty: true,
        changedCells: [cell],
        content: { name: "stdout", text },
      });
    stream("cell-a", 2, "one ");
    stream("cell-a", 3, "two\n");
    stream("cell-b", 4, "three ");
    stream("cell-b", 5, "four\n");
    run.paint();
    const snapshot = run.session.getState().snapshot!;
    expect(snapshot.version).toBe(5);
    expect(snapshot.dirty).toBe(true);
    expect(snapshot.cells[0]!.outputs).toEqual([{ output_type: "stream", name: "stdout", text: "one two\n" }]);
    expect(snapshot.cells[1]!.outputs).toEqual([{ output_type: "stream", name: "stdout", text: "three four\n" }]);
    expect(get).not.toHaveBeenCalled();
    await run.finish();
  });

  it("refreshes the notebook instead of applying a frame with a revision gap", async () => {
    const run = await running();
    const get = vi.spyOn(run.backend, "get");
    run.emit({
      cell: "cell-a",
      kind: "stream",
      version: 3,
      dirty: true,
      changedCells: ["cell-a"],
      content: { name: "stdout", text: "lost\n" },
    });
    run.paint();
    expect(get).toHaveBeenCalledWith("document-a");
    expect(run.session.getState().snapshot?.version).toBe(1);
    expect(run.session.getState().snapshot?.cells[0]?.outputs).toEqual([]);
    await run.finish();
  });

  it("bumps the editor document revision when streaming turns dirty, not on later frames", async () => {
    const revision = () => useEditorDocuments.getState().revision;
    const run = await running();
    const clean = revision();
    run.send("cell-a", "iopub.status.busy");
    run.paint();
    expect(revision()).toBe(clean);
    const stream = (version: number) =>
      run.emit({
        cell: "cell-a",
        kind: "stream",
        version,
        dirty: true,
        changedCells: ["cell-a"],
        content: { name: "stdout", text: `${version}\n` },
      });
    stream(2);
    run.paint();
    const dirty = revision();
    expect(dirty).toBe(clean + 1);
    stream(3);
    run.paint();
    stream(4);
    run.paint();
    expect(revision()).toBe(dirty);
    await run.finish();
    expect(revision()).toBe(dirty);
  });

  it("bumps the editor document revision when an edit turns dirty and when save clears it", async () => {
    const revision = () => useEditorDocuments.getState().revision;
    const m = model();
    const session = new NotebookSession("/p/a.ipynb", m.backend, true);
    await session.load();
    const clean = revision();
    session.edit({ type: "setSource", cell: "cell-a", source: "draft" });
    expect(revision()).toBe(clean + 1);
    await session.settled();
    const settled = revision();
    expect(settled).toBe(clean + 2);
    await session.save();
    expect(session.isDirty()).toBe(false);
    const saved = revision();
    expect(saved).toBe(settled + 1);
    session.reveal("cell-a");
    expect(revision()).toBe(saved);
    await session.close();
  });
});
