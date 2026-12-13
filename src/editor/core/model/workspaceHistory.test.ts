import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { redo, redoDepth, undo, undoDepth, history } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { _provideOpenEditorPaths, workspaceEditHistory } from "@/editor/api";
import { installWorkspaceEditUndo } from "@/features/code-insight/workspaceUndo";
import {
  provideEditorService,
  provideNotificationService,
  type EditorService,
  type NotificationService,
} from "@/workbench/contributions";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { createMemoryBackend, type MemoryBackend } from "../backend";
import { _resetLanguages } from "../cm/languages";
import { DocumentManager } from "./document";
import { EditorSlot, type SlotHost } from "./slot";
import { attachDocument } from "./attachment";

const commands = vi.hoisted(() => ({ undoWorkspaceEdit: vi.fn(), redoWorkspaceEdit: vi.fn() }));
vi.mock("@/bindings", () => ({ commands }));
const host: SlotHost = { onFocus() {}, onBlur() {}, onSelection() {}, onUserEdit() {}, onContextMenu() {} };
let manager: DocumentManager;
let backend: MemoryBackend;
let notify = vi.fn<(n: { level: "info" | "warning" | "error"; title: string; body?: string }) => void>();
let slots: EditorSlot[];
let attached: EditorView | null;

beforeEach(() => {
  _resetLanguages();
  backend = createMemoryBackend({ "/p/A.java": "old", "/p/B.java": "old", "/p/closed.java": "old" });
  notify = vi.fn();
  manager = new DocumentManager(backend, { settings: () => ({ files: { autoSave: false } }), notify });
  manager.start();
  slots = [];
  attached = null;
  commands.undoWorkspaceEdit.mockReset().mockImplementation(async () => {
    await replace("old");
    return { status: "ok", data: null };
  });
  commands.redoWorkspaceEdit.mockReset().mockImplementation(async () => {
    await replace("new");
    return { status: "ok", data: null };
  });
});
afterEach(() => {
  attached?.destroy();
  slots.forEach((s) => s.dispose());
  manager.stop();
});

async function open(path: string, from?: EditorSlot) {
  const slot = new EditorSlot(await manager.acquire(path), String(slots.length), host, from ? { from } : undefined);
  slots.push(slot);
  return slot;
}
async function replace(text: string) {
  await Promise.all(
    [...backend.docs.values()].map(async (d) => {
      backend.patch(d.id, [{ from: 0, to: 3, insert: text }], true);
      await backend.save(d.id);
    }),
  );
  backend.files.set("/p/closed.java", text);
}
async function rename() {
  await replace("new");
  emitLocalIdeEvent({
    type: "workspaceEditApplied",
    id: 9,
    paths: ["/p/A.java", "/p/B.java", "/p/closed.java"],
    moves: [],
    byAgent: false,
  });
}
function historyStep(slot: EditorSlot, forward = false) {
  return (forward ? redo : undo)({
    state: slot.currentState(),
    dispatch: (tr) => slot.dispatchLocal(tr),
  });
}

it("editor Undo and Redo restore the entire Java rename, with one step in every split and background tab", async () => {
  const a = await open("/p/A.java");
  const split = await open("/p/A.java");
  const b = await open("/p/B.java");
  await rename();
  for (const s of slots) expect(undoDepth(s.currentState())).toBe(1);
  expect(historyStep(split)).toBe(true);
  await vi.waitFor(() => expect(backend.files.get("/p/closed.java")).toBe("old"));
  for (const s of slots) {
    expect(s.currentState().doc.toString()).toBe("old");
    expect(undoDepth(s.currentState())).toBe(0);
    expect(redoDepth(s.currentState())).toBe(1);
  }
  expect(commands.undoWorkspaceEdit).toHaveBeenCalledExactlyOnceWith(9);
  historyStep(b, true);
  await vi.waitFor(() => expect(backend.files.get("/p/closed.java")).toBe("new"));
  expect(a.currentState().doc.toString()).toBe("new");
  expect(undoDepth(a.currentState())).toBe(1);
  expect(commands.redoWorkspaceEdit).toHaveBeenCalledExactlyOnceWith(9);
});

it("notification Undo consumes the same marker and never makes Cmd+Z reapply a single file", async () => {
  const a = await open("/p/A.java");
  await rename();
  await workspaceEditHistory(9);
  expect(a.currentState().doc.toString()).toBe("old");
  expect(historyStep(a)).toBe(false);
  expect(redoDepth(a.currentState())).toBe(1);
  expect(commands.undoWorkspaceEdit).toHaveBeenCalledOnce();
});

it("preserves earlier local history and refuses the notification until later typing is undone", async () => {
  const a = await open("/p/A.java");
  a.dispatchLocal({ changes: { from: 3, insert: "!" }, userEvent: "input.type" });
  await a.model.sync.whenIdle();
  await rename();
  a.dispatchLocal({ changes: { from: 4, insert: "?" }, userEvent: "input.type" });
  await expect(workspaceEditHistory(9)).rejects.toThrow("Undo newer editor changes");
  expect(commands.undoWorkspaceEdit).not.toHaveBeenCalled();
  undo({ state: a.currentState(), dispatch: (tr) => a.dispatchLocal(tr) });
  await a.model.sync.whenIdle();
  await workspaceEditHistory(9);
  expect(a.currentState().doc.toString()).toBe("old!");
  expect(undoDepth(a.currentState())).toBe(1);
});

it("restores the editor marker when backend guards refuse Undo", async () => {
  const a = await open("/p/A.java");
  await rename();
  commands.undoWorkspaceEdit.mockResolvedValue({
    status: "error",
    error: { kind: "outOfSync", message: "external write" },
  });
  historyStep(a);
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  expect(a.currentState().doc.toString()).toBe("new");
  expect(undoDepth(a.currentState())).toBe(1);
  expect(redoDepth(a.currentState())).toBe(0);
});

it("supports direct CodeMirror Undo from an attached diff view", async () => {
  const att = await attachDocument(manager, "/p/A.java");
  attached = new EditorView({ doc: att.text(), extensions: [att.extension, history()] });
  await Promise.resolve();
  await rename();
  undo(attached);
  await vi.waitFor(() => expect(attached!.state.doc.toString()).toBe("old"));
  expect(commands.undoWorkspaceEdit).toHaveBeenCalledOnce();
  expect(undoDepth(attached.state)).toBe(0);
  attached.destroy();
  attached = null;
  att.release();
});

it.each(["closed file", "new split"])("can redo after a %s opens following Undo", async (kind) => {
  const a = await open("/p/A.java");
  await rename();
  await workspaceEditHistory(9);
  const next = await open(kind === "closed file" ? "/p/B.java" : "/p/A.java", kind === "new split" ? a : undefined);
  expect(next.currentState().doc.toString()).toBe("old");
  historyStep(a, true);
  await vi.waitFor(() => expect(commands.redoWorkspaceEdit).toHaveBeenCalledExactlyOnceWith(9));
  await vi.waitFor(() => expect(next.currentState().doc.toString()).toBe("new"));
  expect(undoDepth(next.currentState())).toBe(1);
  expect(notify).not.toHaveBeenCalled();
});

it("keeps the refactoring notification in sync with editor Undo and Redo", async () => {
  const notices: Parameters<NotificationService["notify"]>[0][] = [];
  provideNotificationService({
    notify: (n) => {
      notices.push(n);
    },
  });
  const stop = installWorkspaceEditUndo();
  try {
    const a = await open("/p/A.java");
    await rename();
    expect(notices.at(-1)?.actions?.[0]?.label).toBe("Undo");
    historyStep(a);
    await vi.waitFor(() => expect(notices.at(-1)?.actions?.[0]?.label).toBe("Redo"));
    historyStep(a, true);
    await vi.waitFor(() => expect(notices.at(-1)?.actions?.[0]?.label).toBe("Undo"));
    await notices.at(-1)!.actions![0]!.run();
    expect(notices.at(-1)?.actions?.[0]?.label).toBe("Redo");
    await notices.at(-1)!.actions![0]!.run();
    expect(a.currentState().doc.toString()).toBe("new");
    expect(notices.at(-1)?.actions?.[0]?.label).toBe("Undo");
  } finally {
    stop();
  }
});

it("rebuilds multiple redo markers in order when a closed file opens", async () => {
  const a = await open("/p/A.java");
  await rename();
  await replace("alt");
  emitLocalIdeEvent({
    type: "workspaceEditApplied",
    id: 10,
    paths: ["/p/A.java", "/p/B.java"],
    moves: [],
    byAgent: true,
  });
  commands.undoWorkspaceEdit.mockImplementation(async (id: number) => {
    await replace(id === 10 ? "new" : "old");
    return { status: "ok", data: null };
  });
  commands.redoWorkspaceEdit.mockImplementation(async (id: number) => {
    await replace(id === 10 ? "alt" : "new");
    return { status: "ok", data: null };
  });
  await workspaceEditHistory(10);
  await workspaceEditHistory(9);
  const b = await open("/p/B.java");
  expect(redoDepth(b.currentState())).toBe(2);
  historyStep(b, true);
  await vi.waitFor(() => expect(a.currentState().doc.toString()).toBe("new"));
  historyStep(a, true);
  await vi.waitFor(() => expect(b.currentState().doc.toString()).toBe("alt"));
  expect(commands.redoWorkspaceEdit.mock.calls.map(([id]) => id)).toEqual([9, 10]);
});

it("refuses redo when a newly opened affected editor has newer typing", async () => {
  await open("/p/A.java");
  await rename();
  await workspaceEditHistory(9);
  const b = await open("/p/B.java");
  b.dispatchLocal({ changes: { from: 3, insert: " own" }, userEvent: "input.type" });
  await expect(workspaceEditHistory(9, true)).rejects.toThrow("Undo newer editor changes");
  expect(commands.redoWorkspaceEdit).not.toHaveBeenCalled();
  expect(b.currentState().doc.toString()).toBe("old own");
});

it("keeps one refactoring history step when a secondary view hands its history to a tab", async () => {
  const att = await attachDocument(manager, "/p/A.java", { sharedHistory: true });
  attached = new EditorView({
    doc: att.text(),
    extensions: [att.extension],
    dispatchTransactions: att.dispatchTransactions,
  });
  await Promise.resolve();
  await rename();
  const tab = await open("/p/A.java");
  expect(undoDepth(tab.currentState())).toBe(1);
  historyStep(tab);
  await vi.waitFor(() => expect(attached!.state.doc.toString()).toBe("old"));
  expect(undoDepth(tab.currentState())).toBe(0);
  expect(commands.undoWorkspaceEdit).toHaveBeenCalledOnce();
  attached.destroy();
  attached = null;
  att.release();
});

it("keeps refactoring markers current while a secondary view is unmounted", async () => {
  const att = await attachDocument(manager, "/p/A.java", { sharedHistory: true });
  attached = new EditorView({
    doc: att.text(),
    extensions: att.extension,
    dispatchTransactions: att.dispatchTransactions,
  });
  await Promise.resolve();
  attached.destroy();
  attached = null;
  await rename();
  const tab = await open("/p/A.java");
  expect(undoDepth(tab.currentState())).toBe(1);
  historyStep(tab);
  await vi.waitFor(() => expect(tab.currentState().doc.toString()).toBe("old"));
  expect(commands.undoWorkspaceEdit).toHaveBeenCalledOnce();
  att.release();
});

it("editors on a file the edit renamed reopen at its new path, through Undo and Redo", async () => {
  const live = () => slots.filter((s) => !closed.has(s));
  const closed = new Set<EditorSlot>();
  const openFile = vi.fn(async (path: string) => {
    if (!live().some((s) => s.model.path === path)) await open(path);
  });
  const closePath = vi.fn(async (path: string) => {
    for (const s of live())
      if (s.model.path === path) {
        closed.add(s);
        s.dispose();
      }
    return true;
  });
  provideEditorService({
    openFile,
    closePath,
    activePath: () => live().at(-1)?.model.path ?? null,
    saveAll: vi.fn(),
  } as unknown as EditorService);
  _provideOpenEditorPaths(() => live().map((s) => s.model.path));
  backend.files.set("/p/Renamed.java", "old");
  const moved = async (from: string, to: string, run: () => Promise<unknown>) => {
    openFile.mockClear();
    await run();
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledExactlyOnceWith(to, { focus: false }));
    expect(closePath).toHaveBeenCalledWith(from);
    expect(live().map((s) => s.model.path)).toEqual(["/p/B.java", to]);
  };
  try {
    await open("/p/B.java");
    await open("/p/A.java");
    await moved("/p/A.java", "/p/Renamed.java", async () => {
      await replace("new");
      emitLocalIdeEvent({
        type: "workspaceEditApplied",
        id: 11,
        paths: ["/p/A.java", "/p/Renamed.java", "/p/B.java"],
        moves: [{ from: "/p/A.java", to: "/p/Renamed.java" }],
        byAgent: false,
      });
    });
    // Reopened editors take part in the refactoring's history like the ones they replace.
    await moved("/p/Renamed.java", "/p/A.java", () => workspaceEditHistory(11));
    await moved("/p/A.java", "/p/Renamed.java", () => workspaceEditHistory(11, true));
    await moved("/p/Renamed.java", "/p/A.java", () => workspaceEditHistory(11));
    expect(notify).not.toHaveBeenCalled();
  } finally {
    provideEditorService(undefined as unknown as EditorService);
    _provideOpenEditorPaths(() => []);
  }
});

it("still undoes after the project's metadata was read again, not in another project", async () => {
  const previous = useProject.getState().project;
  const project = { root: "/p", name: "p" } as NonNullable<typeof previous>;
  try {
    useProject.setState({ project });
    await rename();
    useProject.setState({ project: { ...project } });
    await workspaceEditHistory(9);
    expect(commands.undoWorkspaceEdit).toHaveBeenCalledExactlyOnceWith(9);
    useProject.setState({ project: { ...project, root: "/other" } });
    await expect(workspaceEditHistory(9, true)).rejects.toThrow("no longer open");
    expect(commands.redoWorkspaceEdit).not.toHaveBeenCalled();
  } finally {
    useProject.setState({ project: previous });
  }
});
