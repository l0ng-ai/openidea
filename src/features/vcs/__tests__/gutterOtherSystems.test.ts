import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const hunk = { kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "old\n" };
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsRoots: async () => ({ status: "ok", data: [] }),
      vcsLineHunks: (path: string) => {
        calls.push(`base:${path}`);
        return Promise.resolve({ status: "ok", data: [hunk] });
      },
      vcsLinkedFileHasHistory: (path: string) => {
        calls.push(`history:${path}`);
        return Promise.resolve({ status: "ok", data: path === "/p/linked/notes.txt" });
      },
      vcsStagingLineHunks: (path: string) => {
        calls.push(`index:${path}`);
        if (path === "/p/linked/notes.txt" || path === "/p/plain.txt")
          return Promise.resolve({ status: "ok", data: null });
        // A working copy has no index.
        return Promise.resolve({ status: "error", error: { message: "not a git repository" } });
      },
    },
  };
});

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getAction, isActionEnabled } from "@/platform/actions";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { getFileDecoration, setFileDecorations } from "@/workbench/contributions";
import {
  _emitEditorEvent,
  _addEditor,
  _removeEditor,
  _setActiveEditor,
  documentSynced,
  type EditorDocContext,
} from "@/editor/api";
import { registerVcsActions } from "../actions";
import { changeMarkers, editorHunks } from "../gutter";
import { installVcsStore, useVcs } from "../store";

beforeEach(() => installVcsStore());

afterEach(() => {
  useVcs.setState(useVcs.getInitialState(), true);
  useProject.setState({ project: null, settings: null });
  vi.useRealTimers();
  calls.length = 0;
  vi.restoreAllMocks();
});

function openEditor(path: string) {
  const ctx = { path, doc: 1 } as EditorDocContext;
  const sync = vi.fn(async () => {});
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: "new\n", extensions: [changeMarkers(ctx), documentSynced.of(sync)] }),
  });
  const handle = { view, ctx };
  _addEditor(handle);
  _setActiveEditor(handle);
  return {
    view,
    sync,
    close() {
      _removeEditor(handle);
      view.destroy();
    },
  };
}

it("probes ordinary files in a non-VCS project once and does not request hunks on edits", async () => {
  vi.useFakeTimers();
  useProject.setState({ project: { root: "/p" } as never });
  const path = "/p/plain.txt";
  const editor = openEditor(path);
  const unregister = registerVcsActions();
  try {
    await vi.advanceTimersByTimeAsync(40);
    editor.view.dispatch({ changes: { from: 0, insert: "edit " } });
    await vi.advanceTimersByTimeAsync(350);
    expect(calls).toEqual([`history:${path}`]);
    expect(editor.sync).not.toHaveBeenCalled();
    expect(isActionEnabled(getAction("vcs.annotate")!, { projectOpen: true })).toBe(false);
  } finally {
    unregister();
    editor.close();
  }
});

it("keeps the staging gutter empty when an ordinary Git file has no index entry", async () => {
  vi.useFakeTimers();
  const settings = { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as never;
  useProject.setState({ project: { root: "/p", settings } as never, settings });
  useVcs.setState({ available: true, roots: ["/p"] });
  const path = "/p/plain.txt";
  const { close, view } = openEditor(path);
  try {
    await vi.advanceTimersByTimeAsync(40);
    view.dispatch({ changes: { from: 0, insert: "edit " } });
    await vi.advanceTimersByTimeAsync(350);
    expect(editorHunks(view.state)).toHaveLength(0);
    expect(calls).toEqual([`index:${path}`, `history:${path}`, `index:${path}`]);
  } finally {
    close();
  }
});

it("recognizes an excluded link below a registered root without a child status", async () => {
  vi.useFakeTimers();
  const path = "/p/linked/notes.txt";
  useProject.setState({
    project: { root: "/p" } as never,
    settings: { projectStructure: { excluded: ["linked"] } } as never,
  });
  useVcs.setState({ available: true, roots: ["/p"] });
  const { view, close } = openEditor(path);
  try {
    await vi.advanceTimersByTimeAsync(40);
    expect(editorHunks(view.state)).toHaveLength(1);
    expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
    expect(useVcs.getState().status).toEqual([]);
  } finally {
    close();
  }
});

it("refreshes a linked diff on refocus after an external commit without clearing errors", async () => {
  vi.useFakeTimers();
  const path = "/p/linked/notes.txt";
  useProject.setState({ project: { root: "/p" } as never });
  const { view, close } = openEditor(path);
  setFileDecorations("problems", new Map([[path, { error: true, propagate: true }]]));
  try {
    await vi.advanceTimersByTimeAsync(40);
    view.focus();
    await vi.advanceTimersByTimeAsync(350);
    expect(view.hasFocus).toBe(true);
    view.contentDOM.blur();
    await vi.advanceTimersByTimeAsync(350);
    expect(view.hasFocus).toBe(false);
    expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
    vi.spyOn(commands, "vcsLineHunks").mockResolvedValue({ status: "ok", data: [] });
    view.focus();
    await vi.advanceTimersByTimeAsync(350);
    expect(view.hasFocus).toBe(true);
    expect(editorHunks(view.state)).toHaveLength(0);
    expect(getFileDecoration(path)?.color).toBeUndefined();
    expect(getFileDecoration(path)?.error).toBe(true);
    expect(calls.filter((c) => c.startsWith("history:"))).toHaveLength(1);
  } finally {
    close();
    setFileDecorations("problems", new Map());
  }
});

it("checks the saved file on a quick close and ignores a late result after reopening", async () => {
  vi.useFakeTimers();
  const path = "/p/linked/notes.txt";
  useProject.setState({ project: { root: "/p" } as never });
  const hunks = vi.spyOn(commands, "vcsLineHunks").mockResolvedValueOnce({ status: "ok", data: [] });
  const editor = openEditor(path);
  await vi.advanceTimersByTimeAsync(40);
  expect(getFileDecoration(path)).toBeUndefined();
  editor.view.dispatch({ changes: { from: 0, insert: "edit " } });
  editor.close();
  _emitEditorEvent({ type: "docClosed", doc: 1, path });
  await vi.advanceTimersByTimeAsync(500);
  expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");

  let finish!: () => void;
  hunks.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: "ok", data: [] });
      }),
  );
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(500);
  expect(hunks).toHaveBeenCalledTimes(3);
  _emitEditorEvent({ type: "docOpened", doc: 2, path, language: "text" });
  finish();
  await vi.advanceTimersByTimeAsync(500);
  expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(500);
  expect(hunks).toHaveBeenCalledTimes(3);
});

it.each(["vcsLinkedFileHasHistory", "vcsLineHunks"] as const)(
  "keeps the last known change when %s fails for a closed link",
  async (command) => {
    vi.useFakeTimers();
    const path = "/p/linked/notes.txt";
    useProject.setState({ project: { root: "/p" } as never });
    const editor = openEditor(path);
    await vi.advanceTimersByTimeAsync(40);
    editor.close();
    vi.spyOn(commands, command).mockRejectedValueOnce(new Error("temporarily unavailable"));
    _emitEditorEvent({ type: "docClosed", doc: 1, path });
    await vi.advanceTimersByTimeAsync(500);
    expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
    vi.spyOn(commands, "vcsLineHunks").mockResolvedValueOnce({ status: "ok", data: [] });
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(500);
    expect(getFileDecoration(path)).toBeUndefined();
  },
);

it("retains a linked change across a failed editor refresh and close", async () => {
  vi.useFakeTimers();
  const path = "/p/linked/notes.txt";
  useProject.setState({ project: { root: "/p" } as never });
  const editor = openEditor(path);
  await vi.advanceTimersByTimeAsync(40);
  const hunks = vi.spyOn(commands, "vcsLineHunks").mockRejectedValueOnce(new Error("unavailable"));
  editor.view.focus();
  await vi.advanceTimersByTimeAsync(350);
  editor.close();
  expect(hunks).toHaveBeenCalledTimes(1);
  expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
  _emitEditorEvent({ type: "docClosed", doc: 1, path });
  await vi.advanceTimersByTimeAsync(500);
  expect(hunks).toHaveBeenCalledTimes(2);
  expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
});

it("distinguishes an inaccessible closed target from a missing one", async () => {
  vi.useFakeTimers();
  const path = "/p/linked/notes.txt";
  useProject.setState({ project: { root: "/p" } as never });
  const editor = openEditor(path);
  await vi.advanceTimersByTimeAsync(40);
  editor.close();
  vi.spyOn(commands, "vcsLinkedFileHasHistory").mockResolvedValue({ status: "ok", data: false });
  vi.spyOn(commands, "fsEntryKind")
    .mockRejectedValueOnce({ kind: "permissionDenied" })
    .mockRejectedValueOnce({ kind: "notFound" });
  _emitEditorEvent({ type: "docClosed", doc: 1, path });
  await vi.advanceTimersByTimeAsync(500);
  expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(500);
  expect(getFileDecoration(path)).toBeUndefined();
});

it("rechecks a closed link when the watcher reports only its parent directory", async () => {
  vi.useFakeTimers();
  const path = "/p/linked/notes.txt";
  useProject.setState({ project: { root: "/p" } as never });
  const editor = openEditor(path);
  await vi.advanceTimersByTimeAsync(40);
  editor.close();
  _emitEditorEvent({ type: "docClosed", doc: 1, path });
  await vi.advanceTimersByTimeAsync(500);
  const history = vi.spyOn(commands, "vcsLinkedFileHasHistory").mockResolvedValueOnce({ status: "ok", data: false });
  vi.spyOn(commands, "fsEntryKind").mockRejectedValueOnce({ kind: "notFound" });
  const removed = (dir: string) =>
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [dir], ignoreRules: [] });
  removed("/p/link");
  await vi.advanceTimersByTimeAsync(500);
  expect(history).not.toHaveBeenCalled();
  expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
  removed("/p/linked");
  await vi.advanceTimersByTimeAsync(500);
  expect(history).toHaveBeenCalledWith(path);
  expect(getFileDecoration(path)).toBeUndefined();
});

it("decorates a changed linked document without adding it to the project's changes", async () => {
  vi.useFakeTimers();
  const path = "/p/linked/notes.txt";
  const folder = "/p/linked";
  useProject.setState({ project: { root: "/p" } as never });
  const { view, close } = openEditor(path);
  setFileDecorations("problems", new Map([[path, { error: true, propagate: true }]]));
  try {
    await vi.advanceTimersByTimeAsync(40);
    expect(editorHunks(view.state)).toHaveLength(1);
    expect(getFileDecoration(path)).toMatchObject({ color: "var(--vcs-modified)", error: true });
    expect(getFileDecoration(folder)).toEqual({ error: true });
    expect(useVcs.getState().status).toEqual([]);
    useProject.setState({ settings: { vcs: { showDirtyDirectories: true } } as never });
    expect(getFileDecoration(folder)).toEqual({ color: "var(--vcs-modified)", error: true });

    vi.spyOn(commands, "vcsLineHunks").mockResolvedValueOnce({ status: "ok", data: [] });
    view.dispatch({ changes: { from: 0, to: 3, insert: "old" } });
    await vi.advanceTimersByTimeAsync(350);
    expect(getFileDecoration(path)?.color).toBeUndefined();
    expect(getFileDecoration(folder)).toEqual({ error: true });

    view.dispatch({ changes: { from: 0, to: 3, insert: "new" } });
    await vi.advanceTimersByTimeAsync(350);
    expect(getFileDecoration(folder)?.color).toBe("var(--vcs-modified)");
    setFileDecorations("vcs", new Map([[path, { color: "var(--vcs-conflict)" }]]));
    expect(getFileDecoration(path)?.color).toBe("var(--vcs-conflict)");
    setFileDecorations("vcs", new Map());
    expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
    _emitEditorEvent({ type: "docClosed", doc: 1, path });
    setFileDecorations("problems", new Map());
    await vi.advanceTimersByTimeAsync(500);
    expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
    expect(getFileDecoration(folder)).toEqual({ color: "var(--vcs-modified)" });
    expect(useVcs.getState().status).toEqual([]);

    // The target was committed while the IDE was in the background.
    vi.mocked(commands.vcsLineHunks).mockResolvedValueOnce({ status: "ok", data: [] });
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(500);
    expect(getFileDecoration(path)).toBeUndefined();
    expect(getFileDecoration(folder)).toBeUndefined();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(500);
    expect(getFileDecoration(path)?.color).toBe("var(--vcs-modified)");
    useProject.setState({ project: null });
    expect(getFileDecoration(path)).toBeUndefined();
  } finally {
    close();
    setFileDecorations("problems", new Map());
  }
});

it.each([
  { available: false, roots: [] },
  { available: true, roots: ["/p"] },
])("shows linked-file changes against HEAD (registered roots: $roots)", async ({ available, roots }) => {
  const settings = { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as never;
  useProject.setState({ project: { root: "/p", settings } as never, settings });
  useVcs.setState({ available, roots });
  const path = "/p/linked/notes.txt";
  if (available)
    useVcs.setState({
      byPath: new Map([
        [path, { path, relPath: "linked/notes.txt", staged: null, unstaged: "untracked", renamedFrom: null }],
      ]),
    });
  vi.useFakeTimers();
  const { view, close } = openEditor(path);
  const unregister = registerVcsActions();
  try {
    const action = getAction("vcs.annotate")!;
    const context = { projectOpen: true, vcsAvailable: available };
    expect(isActionEnabled(action, context, path)).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    expect(editorHunks(view.state)).toHaveLength(1);
    expect(editorHunks(view.state)[0]?.staging).toBeUndefined();
    expect(isActionEnabled(action, context, path)).toBe(true);
    expect(isActionEnabled(action, context)).toBe(true);
    expect(isActionEnabled(action, { ...context, vcsAvailable: false, gitDisabled: true }, path)).toBe(false);
    view.dispatch({ changes: { from: 0, insert: "edit " } });
    await vi.advanceTimersByTimeAsync(350);
    expect(calls).toEqual([`history:${path}`, `base:${path}`, `base:${path}`]);
  } finally {
    unregister();
    close();
  }
});

describe("change markers of a working copy's file in a project with Git's staging area on", () => {
  it("are read against its base, not Git's index (Review #2 P0 7)", async () => {
    useProject.setState({ settings: { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as never });
    useVcs.setState({
      available: true,
      root: "/p",
      roots: ["/p/app", "/p/wc"],
      kinds: { "/p/app": "git", "/p/wc": "subversion" },
    });
    const path = "/p/wc/notes.txt";
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "new\n",
        extensions: [changeMarkers({ path } as Parameters<typeof changeMarkers>[0])],
      }),
    });
    try {
      await vi.waitFor(() => expect(editorHunks(view.state)).toHaveLength(1));
      expect(calls).toEqual([`base:${path}`]);
      expect(getFileDecoration(path)?.color).toBeUndefined();
    } finally {
      view.destroy();
    }
  });
});
