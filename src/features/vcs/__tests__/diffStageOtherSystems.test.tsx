import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ContextMenuHost } from "@/ui";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsDiffEntries: (entries: unknown[]) => ok(entries.map(() => ({ mode: "100644", gitlink: null }))),
      vcsFileAt: () => ok("one\ntwo\n"),
      vcsFileMode: () => ok("100644"),
      fsProbe: () => ok({ size: 8, binary: false, tooLarge: false }),
    },
  };
});

import { _provideDocumentAttacher } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { attachDocument } from "@/editor/core/model/attachment";
import { DocumentManager } from "@/editor/core/model/document";
import { useProject } from "@/platform/project";
import type { EditorInput } from "@/workbench/contributions";
import { DiffEditor } from "../DiffEditor";
import { useVcs } from "../store";

const gitFile = "/p/app/a.txt";
const svnFile = "/p/wc/a.txt";
let manager: DocumentManager;

beforeEach(() => {
  const backend = createMemoryBackend({ [gitFile]: "one\nTWO\n", [svnFile]: "one\nTWO\n" });
  manager = new DocumentManager(backend, { settings: () => ({ files: { autoSave: false } }), notify: vi.fn() });
  manager.start();
  _provideDocumentAttacher((p, options) => attachDocument(manager, p, options));
  useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never });
  useVcs.setState({
    root: "/p",
    roots: ["/p/app", "/p/wc"],
    kinds: { "/p/app": "git", "/p/wc": "subversion" },
  });
});

afterEach(() => {
  useVcs.setState({ roots: [], kinds: {} });
  useProject.setState({ project: null });
});

const diff = (path: string) =>
  ({
    kind: "diff",
    key: `diff:${path}`,
    data: { path, left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } },
  }) as unknown as EditorInput;

describe("the diff of a working-copy file against its base (Review #2)", () => {
  it.each([
    [gitFile, true],
    [svnFile, false],
  ] as const)(
    "keeps staging off the toolbar and offers it only for Git in the context menu (%s)",
    async (path, isGit) => {
      const view = render(
        <>
          <DiffEditor input={diff(path)} />
          <ContextMenuHost />
        </>,
      );
      try {
        await waitFor(() => expect(view.container.querySelectorAll(".cm-editor")).toHaveLength(2));
        const toolbar = screen.getByRole("toolbar", { name: "Diff" });
        expect(within(toolbar).queryByRole("button", { name: "Stage Change (git add hunk)" })).toBeNull();
        expect(within(toolbar).queryByRole("button", { name: "Unstage Change" })).toBeNull();
        fireEvent.contextMenu(view.container.querySelector(".cm-merge-b .cm-content")!);
        const menu = await screen.findByRole("menu", { name: "Context menu" });
        if (isGit)
          expect(within(menu).getByRole("menuitem", { name: "Stage Change (git add hunk)" })).toBeInTheDocument();
        else expect(within(menu).queryByRole("menuitem", { name: "Stage Change (git add hunk)" })).toBeNull();
      } finally {
        view.unmount();
      }
    },
  );
});
