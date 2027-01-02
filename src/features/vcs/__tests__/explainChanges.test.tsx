/**
 * The **Explain Changes** row of a diff's context menu: the draft it sends carries the narrowest
 * scope the click offers — the selected lines, else the hunk under the cursor, else the file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { _provideDocumentAttacher } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { attachDocument } from "@/editor/core/model/attachment";
import { DocumentManager } from "@/editor/core/model/document";
import { registerAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { ContextMenuHost } from "@/ui";
import { diffInput, type DiffData } from "../diffInput";
import { loadDiffOptions, saveDiffOptions } from "../diffOptions";
import { DiffEditor } from "../DiffEditor";
import { StagingDiff } from "../StagingDiff";
import { useVcs } from "../store";

const texts = vi.hoisted(() => ({
  base: "one\ntwo\nthree\n",
  index: "one\nTWO\nthree\n",
  working: "ONE\nTWO\nTHREE\n",
  path: "/p/a.ts",
}));

const sent = vi.hoisted(() => vi.fn());

vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeActionFrom: sent,
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsDiffEntries: (entries: unknown[]) => ok(entries.map(() => ({ mode: "100644", gitlink: null }))),
      vcsFileAt: () => ok(texts.base),
      vcsFileMode: () => ok("100644"),
      vcsStagedText: () => ok({ text: texts.index, version: "1", exists: true }),
      fsProbe: () => ok({ size: 32, binary: false, tooLarge: false }),
      fsReadText: () => ok(texts.working),
    },
  };
});

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openFile: vi.fn(), openInput: vi.fn() }),
}));

let manager: DocumentManager;
let dispose: () => void;

beforeEach(() => {
  sent.mockReset();
  texts.base = "one\ntwo\nthree\n";
  texts.index = "one\nTWO\nthree\n";
  texts.working = "ONE\nTWO\nTHREE\n";
  const backend = createMemoryBackend({ [texts.path]: texts.working });
  manager = new DocumentManager(backend, { settings: () => ({ files: { autoSave: false } }), notify: vi.fn() });
  manager.start();
  _provideDocumentAttacher((path, options) => attachDocument(manager, path, options));
  useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never });
  useVcs.setState({ root: "/p", roots: ["/p"], kinds: { "/p": "git" } });
  dispose = registerAction({ id: "agents.newTask", title: "New Agent Task", run: vi.fn() });
  saveDiffOptions({ ...loadDiffOptions(), mode: "split" });
});

afterEach(() => {
  dispose();
  manager.stop();
  _provideDocumentAttacher(null);
  useVcs.setState({ roots: [], kinds: {} });
  useProject.setState({ project: null });
  saveDiffOptions({ ...loadDiffOptions(), mode: "split" });
});

const workingDiff = () =>
  diffInput({ path: texts.path, left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } });

/**
 * Opens the diff's context menu on `target`, retrying until the editor has laid itself out. The
 * coordinates are fixed because jsdom gives the panes no real layout; the left pane is the one
 * CodeMirror has measured, so they map onto its first line.
 */
async function openMenu(target: () => Element | null): Promise<HTMLElement> {
  await waitFor(
    () => {
      const element = target();
      expect(element).not.toBeNull();
      fireEvent.contextMenu(element!, { clientX: 1, clientY: 1 });
      expect(screen.queryByRole("menu", { name: "Context menu" })).not.toBeNull();
    },
    { timeout: 5_000 },
  );
  return screen.getByRole("menu", { name: "Context menu" });
}

/** Clicks the row and returns the draft it sent to the agent. */
async function explainChanges(menu: HTMLElement): Promise<string> {
  const row = within(menu).getByRole("menuitem", { name: "Explain Changes" });
  expect(row).not.toBeDisabled();
  expect(within(menu).queryByRole("menu", { name: "Explain Changes" })).toBeNull();
  fireEvent.click(row);
  expect(sent).toHaveBeenCalledOnce();
  return sent.mock.calls[0]![2] as string;
}

describe("Explain Changes", () => {
  it("drafts the selected lines when the click falls inside a selection", async () => {
    const view = render(
      <>
        <DiffEditor input={workingDiff()} />
        <ContextMenuHost />
      </>,
    );
    try {
      await waitFor(() => expect(view.container.querySelectorAll(".cm-editor")).toHaveLength(2));
      const pane = EditorView.findFromDOM(view.container.querySelector<HTMLElement>(".cm-merge-a")!)!;
      pane.dispatch({ selection: { anchor: 0, head: pane.state.doc.length } });
      const arg = await explainChanges(await openMenu(() => view.container.querySelector(".cm-merge-a .cm-line")));
      expect(arg).toContain(`File: ${texts.path}`);
      expect(arg).toMatch(/^Versions: HEAD -> /m);
      expect(arg).toMatch(/^Lines: the selected lines, (left|right) 1-/m);
    } finally {
      view.unmount();
    }
  });

  it("drafts the hunk under the cursor when nothing is selected", async () => {
    const view = render(
      <>
        <DiffEditor input={workingDiff()} />
        <ContextMenuHost />
      </>,
    );
    try {
      await waitFor(() => expect(view.container.querySelectorAll(".cm-editor")).toHaveLength(2));
      const arg = await explainChanges(await openMenu(() => view.container.querySelector(".cm-merge-a .cm-line")));
      expect(arg).not.toContain("the selected lines");
      expect(arg).toMatch(/^Lines: the current hunk, (left|right) \d/m);
    } finally {
      view.unmount();
    }
  });

  it("drafts the hunk of a deleted line in the unified view", async () => {
    texts.base = "one\ntwo\nthree\nfour\nfive\n";
    texts.working = "ONE\nthree\nfour\nfive\n";
    saveDiffOptions({ ...loadDiffOptions(), mode: "unified" });
    const view = render(
      <>
        <DiffEditor input={workingDiff()} />
        <ContextMenuHost />
      </>,
    );
    try {
      await waitFor(() => expect(view.container.querySelectorAll(".cm-editor")).toHaveLength(1));
      const arg = await explainChanges(
        await openMenu(() => view.container.querySelector(".cm-diffChunkRows-deleted > .cm-diffChunkRow")),
      );
      expect(arg).not.toContain("the selected lines");
      expect(arg).toMatch(/^Lines: the current hunk, (left|right) \d/m);
    } finally {
      view.unmount();
    }
  });

  it("names the index version of a staged file", async () => {
    const data: DiffData = {
      path: texts.path,
      left: { type: "rev", rev: "HEAD" },
      middle: { type: "rev", rev: ":0" },
      right: { type: "worktree" },
    };
    const view = render(
      <>
        <StagingDiff input={diffInput(data)} onClose={vi.fn()} />
        <ContextMenuHost />
      </>,
    );
    try {
      await waitFor(() => expect(view.container.textContent).toContain("THREE"));
      const arg = await explainChanges(await openMenu(() => view.container.querySelector(".cm-content")));
      expect(arg).toContain(`File: ${texts.path}`);
      expect(arg).toMatch(/^Versions: HEAD -> Index -> /m);
      expect(arg).toMatch(/^Lines: /m);
    } finally {
      view.unmount();
    }
  });
});
