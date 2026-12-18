import type { FileStatus, PatchSource } from "@/bindings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createPatch: vi.fn(),
  writeClipboardText: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsCreatePatch: (repo: string | null, source: PatchSource, base: string | null) =>
        mocks.createPatch(repo, source, base),
    },
  };
});
vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/clipboard")>()),
  writeClipboardText: mocks.writeClipboardText,
}));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));

import { copyChangesAsPatch } from "../patches";
import { useVcs } from "../store";

const modified = (path: string, relPath: string, renamedFrom: string | null = null): FileStatus => ({
  path,
  relPath,
  staged: null,
  unstaged: renamedFrom ? "renamed" : "modified",
  renamedFrom,
});

const originalVcs = useVcs.getState();

function project(repo: string, files: FileStatus[], root: string | null = "/work/app") {
  useVcs.setState({
    root,
    repo,
    roots: ["/work/app/front", "/work/app/back"],
    status: files,
    byPath: new Map(files.map((f) => [f.path, f])),
  });
}

const front = modified("/work/app/front/same.txt", "same.txt");
const back = modified("/work/app/back/same.txt", "same.txt");

beforeEach(() => {
  mocks.createPatch.mockReset();
  mocks.writeClipboardText.mockReset();
  mocks.notify.mockReset();
  mocks.writeClipboardText.mockResolvedValue(undefined);
  mocks.createPatch.mockResolvedValue({ status: "ok", data: "patch\n" });
});

afterEach(() => useVcs.setState(originalVcs));

describe("Copy as Patch to Clipboard for local changes", () => {
  it("reads the files of a repository other than the selected one from that repository", async () => {
    project("/work/app/front", [front, back]);
    await copyChangesAsPatch(["/work/app/back/same.txt"]);
    expect(mocks.createPatch).toHaveBeenCalledExactlyOnceWith(
      null,
      { from: "changes", paths: ["/work/app/back/same.txt"], reverse: false },
      "/work/app/back",
    );
    expect(mocks.writeClipboardText).toHaveBeenCalledExactlyOnceWith("patch\n");
  });

  it("joins files of several repositories at their common directory, as Create Patch does", async () => {
    project("/work/app/front", [front, back]);
    await copyChangesAsPatch(["/work/app/front/same.txt", "/work/app/back/same.txt"]);
    expect(mocks.createPatch).toHaveBeenCalledExactlyOnceWith(
      null,
      { from: "changes", paths: ["/work/app/front/same.txt", "/work/app/back/same.txt"], reverse: false },
      "/work/app",
    );
  });

  it("keeps a rename's old name with its own repository", async () => {
    const renamed = modified("/work/app/back/new.txt", "new.txt", "old.txt");
    project("/work/app/front", [front, renamed]);
    await copyChangesAsPatch(["/work/app/back/new.txt"]);
    expect(mocks.createPatch).toHaveBeenCalledExactlyOnceWith(
      null,
      { from: "changes", paths: ["/work/app/back/new.txt", "/work/app/back/old.txt"], reverse: false },
      "/work/app/back",
    );
  });

  it("patches the selected repository's own files relative to that repository", async () => {
    project("/work/app/front", [front, back]);
    await copyChangesAsPatch(["/work/app/front/same.txt"]);
    expect(mocks.createPatch).toHaveBeenCalledExactlyOnceWith(
      null,
      { from: "changes", paths: ["/work/app/front/same.txt"], reverse: false },
      "/work/app/front",
    );
  });

  it("finds the common directory without a project root", async () => {
    project("/work/app/front", [front, back], null);
    await copyChangesAsPatch(["/work/app/front/same.txt", "/work/app/back/same.txt"]);
    expect(mocks.createPatch).toHaveBeenCalledExactlyOnceWith(
      null,
      { from: "changes", paths: ["/work/app/front/same.txt", "/work/app/back/same.txt"], reverse: false },
      "/work/app",
    );
  });

  it("leaves a file outside every repository for Git to reject, with the others", async () => {
    const outside = modified("/work/app/docs/notes.txt", "docs/notes.txt");
    project("/work/app/front", [front, outside]);
    await copyChangesAsPatch(["/work/app/front/same.txt", "/work/app/docs/notes.txt"]);
    expect(mocks.createPatch).toHaveBeenCalledExactlyOnceWith(
      null,
      { from: "changes", paths: ["/work/app/front/same.txt", "/work/app/docs/notes.txt"], reverse: false },
      "/work/app/front",
    );
  });

  it("keeps the staging selection on each file's own repository", async () => {
    project("/work/app/front", [front, back]);
    const staging = [{ path: "/work/app/back/same.txt", renamedFrom: null, side: "unstaged" as const }];
    await copyChangesAsPatch({ staging });
    expect(mocks.createPatch).toHaveBeenCalledExactlyOnceWith(
      null,
      { from: "staging", entries: staging, reverse: false },
      null,
    );
  });
});
