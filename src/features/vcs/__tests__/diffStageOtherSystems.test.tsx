import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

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
  it("offers Revert Change but not Git's Stage Change", async () => {
    const git = render(<DiffEditor input={diff(gitFile)} />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Stage Change (git add hunk)" })).toBeInTheDocument(),
    );
    git.unmount();

    const svn = render(<DiffEditor input={diff(svnFile)} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Revert Change" })).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Stage Change (git add hunk)" })).toBeNull();
    svn.unmount();
  });
});
