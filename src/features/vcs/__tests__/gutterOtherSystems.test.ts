import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const hunk = { kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "old\n" };
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsLineHunks: (path: string) => {
        calls.push(`base:${path}`);
        return Promise.resolve({ status: "ok", data: [hunk] });
      },
      vcsStagingLineHunks: (path: string) => {
        calls.push(`index:${path}`);
        // A working copy has no index.
        return Promise.resolve({ status: "error", error: { message: "not a git repository" } });
      },
    },
  };
});

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { changeMarkers, editorHunks } from "../gutter";
import { useVcs } from "../store";

afterEach(() => {
  useVcs.setState({ available: false, roots: [], kinds: {} });
  useProject.setState({ settings: null });
  calls.length = 0;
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
    } finally {
      view.destroy();
    }
  });
});
