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
import { commands } from "@/platform/ipc";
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
    expect(getFileDecoration(folder)).toEqual({ error: true });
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
