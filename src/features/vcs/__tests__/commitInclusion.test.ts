import { beforeEach, describe, expect, it, vi } from "vitest";

const unstage = vi.hoisted(() => vi.fn());
const stage = vi.hoisted(() => vi.fn());
const commit = vi.hoisted(() => vi.fn());
const fileAt = vi.hoisted(() => vi.fn());
const readText = vi.hoisted(() => vi.fn());
const diffHunks = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    isTauri: () => false,
    call: async (p: Promise<{ status: "ok"; data: unknown }>) => (await p).data,
    commands: {
      ...real.commands,
      vcsUnstage: unstage.mockImplementation(() => ok(null)),
      vcsStage: stage.mockImplementation(() => ok(null)),
      vcsCommit: commit.mockImplementation(() => ok("commit1")),
      vcsConfigGet: () => ok("configured"),
      vcsFileAt: fileAt,
      fsReadText: readText,
      vcsDiffHunks: diffHunks,
    },
  };
});

import type { FileStatus } from "@/bindings";
import { commitChanges } from "../changeOps";
import { useCommit } from "../commitStore";
import { hunkKeys } from "../hunks";
import { useVcs } from "../store";

const files: FileStatus[] = Array.from({ length: 20 }, (_, i) => ({
  path: `/p/src/f${i}.ts`,
  relPath: `src/f${i}.ts`,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
}));

const excluded = files.slice(5);

describe("changes left out of a commit (#1539)", () => {
  beforeEach(() => {
    localStorage.clear();
    unstage.mockClear();
    stage.mockClear();
    commit.mockReset().mockImplementation(() => Promise.resolve({ status: "ok", data: "commit1" }));
    useVcs.setState({
      available: false,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      status: files,
      branch: null,
      operations: {},
    });
    useCommit.setState({
      message: "Commit 5 of 20",
      amend: false,
      checks: new Map(excluded.map((f) => [f.path, "none" as const])),
      excludedHunks: new Map([[files[5]!.path, new Set(["h1"])]]),
      excludedHunkLines: new Map(),
      checkResult: null,
    });
  });

  it("keeps the 15 excluded files excluded instead of checking them again", async () => {
    expect(await commitChanges()).toEqual([{ repo: "/p", id: "commit1" }]);
    // Only the 5 checked files go into the commit; the index itself is not touched.
    expect(commit.mock.calls[0]?.[2].stage).toEqual(files.slice(0, 5).map((f) => f.path));
    expect(stage).not.toHaveBeenCalled();
    expect(unstage).not.toHaveBeenCalled();

    const { checks, excludedHunks } = useCommit.getState();
    expect(checks.size).toBe(15);
    expect(excluded.every((f) => checks.get(f.path) === "none")).toBe(true);
    expect(files.slice(0, 5).some((f) => checks.has(f.path))).toBe(false);
    // Block exclusions of files still in the tree are kept too.
    expect(excludedHunks.get(files[5]!.path)).toEqual(new Set(["h1"]));
  });

  it("leaves staged files out of the commit without unstaging them", async () => {
    const staged = { ...files[7]!, staged: "modified" as const, unstaged: null };
    useVcs.setState({ status: [...files.slice(0, 7), staged] });
    expect(await commitChanges()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(commit.mock.calls[0]?.[2].exclude).toEqual([staged.path]);
    expect(unstage).not.toHaveBeenCalled();
  });

  it("commits only the selected repository when another repository has a paused operation", async () => {
    const pending = { ...files[0]!, staged: "modified" as const, unstaged: null };
    const independent = { ...files[1]!, path: "/p/nested/independent.ts", relPath: "independent.ts" };
    useVcs.setState({
      roots: ["/p", "/p/nested"],
      status: [pending, independent],
      operations: { "/p": "revert" },
    });
    useCommit.setState({ checks: new Map([[pending.path, "none"]]) });
    expect(await commitChanges()).toEqual([{ repo: "/p/nested", id: "commit1" }]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]?.[2].stage).toEqual([independent.path]);
  });

  it("passes only the included deleted and added lines to the commit", async () => {
    const file = files[0]!;
    const head = "top\nold one\nold two\nend\n";
    const disk = "top\nnew one\nnew two\nend\n";
    const hunk = {
      kind: "modified",
      start: 1,
      lines: 2,
      oldStart: 1,
      oldLines: 2,
      oldText: "old one\nold two\n",
    } as const;
    const [key] = hunkKeys(disk, [hunk]);
    fileAt.mockResolvedValue({ status: "ok", data: head });
    diffHunks.mockResolvedValue([hunk]);
    useVcs.setState({ status: [file] });
    useCommit.setState({
      checks: new Map([[file.path, "hunks"]]),
      excludedHunkLines: new Map([[file.path, new Map([[key!, { old: new Set([1]), current: new Set([0]) }]])]]),
    });
    readText.mockResolvedValue({ status: "ok", data: disk.replace("new two", "another edit") });
    expect(await commitChanges()).toBeUndefined();
    expect(commit).not.toHaveBeenCalled();
    expect(useCommit.getState().excludedHunkLines.size).toBe(1);

    readText.mockResolvedValue({ status: "ok", data: disk.replace(/\n/g, "\r\n") });
    expect(await commitChanges()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(commit.mock.calls[0]?.[2].partial).toEqual([
      {
        path: file.path,
        hunks: [],
        lineHunks: [
          {
            range: { start: 1, lines: 2, oldStart: 1, oldLines: 2 },
            oldText: hunk.oldText,
            newText: "new one\nnew two\n",
            additions: [1],
            deletions: [0],
          },
        ],
      },
    ]);
    expect(useCommit.getState().excludedHunkLines.size).toBe(0);
  });

  describe("in a file committed only in part (#14846)", () => {
    const file = files[0]!;
    const edited = [1, 3, 5];
    const lines = Array.from({ length: 7 }, (_, i) => `line ${i}`);
    const disk = lines.map((line, i) => `${line}${edited.includes(i) ? " EDIT" : ""}\n`).join("");
    const hunks = edited.map((line) => ({
      kind: "modified" as const,
      start: line,
      lines: 1,
      oldStart: line,
      oldLines: 1,
      oldText: `${lines[line]}\n`,
    }));
    const second = hunkKeys(disk, hunks)[1]!;
    const other: FileStatus = { ...files[1]!, path: "/p/nested/other.ts", relPath: "other.ts" };
    const inclusion = () => {
      const { checks, excludedHunks, excludedHunkLines } = useCommit.getState();
      return [checks.get(file.path), excludedHunks.has(file.path), excludedHunkLines.has(file.path)];
    };

    beforeEach(() => {
      fileAt.mockResolvedValue({ status: "ok", data: `${lines.join("\n")}\n` });
      readText.mockResolvedValue({ status: "ok", data: disk });
      diffHunks.mockResolvedValue(hunks);
      useVcs.setState({ status: [file] });
      useCommit.setState({
        checks: new Map([[file.path, "hunks"]]),
        excludedHunks: new Map([[file.path, new Set([second])]]),
      });
    });

    it.each([false, true])("keeps the block left out unchecked, with Amend %s", async (amend) => {
      useCommit.setState({ amend });
      expect(await commitChanges()).toHaveLength(1);
      expect(commit.mock.calls[0]?.[2].partial[0].hunks).toHaveLength(2);
      expect(inclusion()).toEqual(["none", false, false]);

      // Nothing is checked any more: a second Commit takes nothing.
      useCommit.setState({ message: "Again", amend: false });
      expect(await commitChanges()).toBeUndefined();
      expect(commit).toHaveBeenCalledTimes(1);
    });

    it("keeps the lines left out unchecked", async () => {
      useCommit.setState({
        excludedHunks: new Map(),
        excludedHunkLines: new Map([
          [file.path, new Map([[second, { old: new Set([0]), current: new Set<number>() }]])],
        ]),
      });
      expect(await commitChanges()).toHaveLength(1);
      expect(inclusion()).toEqual(["none", false, false]);
    });

    it("keeps the second block excluded when it was edited before commit", async () => {
      readText.mockResolvedValue({ status: "ok", data: disk.replace("line 3 EDIT", "line 3 EDIT AGAIN") });
      expect(await commitChanges()).toHaveLength(1);
      expect(commit.mock.calls[0]?.[2]).toMatchObject({
        stage: [],
        partial: [{ path: file.path, hunks: [{ start: 1 }, { start: 5 }] }],
      });
    });

    it("honors a content-only exclusion saved before HEAD ranges were recorded", async () => {
      useCommit.setState({ excludedHunks: new Map([[file.path, new Set(["17g2b09:20:0"])]]) });
      expect(await commitChanges()).toHaveLength(1);
      expect(commit.mock.calls[0]?.[2].partial[0].hunks).toMatchObject([{ start: 1 }, { start: 5 }]);
    });

    it("keeps the second identical block excluded when the first edit was reverted", async () => {
      const repeated = hunks.map((h) => ({ ...h, oldText: "same\n" }));
      const original = "0\nsame\n2\nsame\n4\nsame\n6\n";
      const [, key] = hunkKeys(original.replaceAll("same", "new"), repeated);
      useCommit.setState({ excludedHunks: new Map([[file.path, new Set([key!])]]) });
      fileAt.mockResolvedValue({ status: "ok", data: original });
      readText.mockResolvedValue({ status: "ok", data: "0\nsame\n2\nnew\n4\nnew\n6\n" });
      diffHunks.mockResolvedValue(repeated.slice(1));
      expect(await commitChanges()).toHaveLength(1);
      expect(commit.mock.calls[0]?.[2].partial[0].hunks).toMatchObject([{ start: 5 }]);
    });

    it("commits the other blocks after the excluded one was changed back", async () => {
      readText.mockResolvedValue({ status: "ok", data: disk.replace("line 3 EDIT", "line 3") });
      diffHunks.mockResolvedValue([hunks[0]!, hunks[2]!]);
      expect(await commitChanges()).toHaveLength(1);
      expect(commit.mock.calls[0]?.[2].stage).toEqual([file.path]);
    });

    it("stops when an excluded block cannot be matched", async () => {
      useCommit.setState({ excludedHunks: new Map([[file.path, new Set(["gone"])]]) });
      expect(await commitChanges()).toBeUndefined();
      expect(commit).not.toHaveBeenCalled();
      expect(inclusion()).toEqual(["hunks", true, false]);
    });

    it("starts over when the file was checked again while it was committed", async () => {
      commit.mockImplementationOnce(() => {
        useCommit.setState({ checks: new Map([[file.path, "all"]]), excludedHunks: new Map() });
        return Promise.resolve({ status: "ok", data: "commit1" });
      });
      expect(await commitChanges()).toHaveLength(1);
      expect(inclusion()).toEqual([undefined, false, false]);
    });

    describe("with a commit that stopped at a later repository (#14968)", () => {
      const hookFails = (root: string) =>
        root === "/p" ? Promise.resolve({ status: "ok", data: "commit1" }) : Promise.reject(new Error("hook"));
      const committedRoots = () => commit.mock.calls.map(([root]) => root as string);

      beforeEach(() => {
        useVcs.setState({ repo: "/p/nested", roots: ["/p", "/p/nested"], status: [file, other] });
        useCommit.setState({ author: "A <a@example.com>" });
        commit.mockImplementation(hookFails);
      });

      it.each([false, true])("retries only the remaining repository, with Amend %s", async (amend) => {
        useCommit.setState({ amend });
        expect(await commitChanges()).toBeUndefined();
        expect(committedRoots()).toEqual(["/p", "/p/nested"]);
        expect(useCommit.getState()).toMatchObject({ message: "Commit 5 of 20", author: "A <a@example.com>", amend });
        expect(inclusion()).toEqual(["none", false, false]);

        // The block left out is edited meanwhile, and the hook refuses once more.
        useVcs.setState({ status: [{ ...file }, other] });
        expect(await commitChanges()).toBeUndefined();
        commit.mockImplementation(() => Promise.resolve({ status: "ok", data: "commit2" }));
        expect(await commitChanges()).toHaveLength(1);
        expect(committedRoots()).toEqual(["/p", "/p/nested", "/p/nested", "/p/nested"]);
        expect(commit.mock.calls.at(-1)?.[2]).toMatchObject({ amend, stage: [other.path], partial: [] });
        expect(inclusion()).toEqual(["none", false, false]);
      });

      it("commits a block that is checked again for the retry", async () => {
        await commitChanges();
        useCommit.setState((s) => ({ checks: new Map(s.checks).set(file.path, "all") }));
        commit.mockImplementation(() => Promise.resolve({ status: "ok", data: "commit2" }));
        expect(await commitChanges()).toHaveLength(2);
        expect(committedRoots()).toEqual(["/p", "/p/nested", "/p", "/p/nested"]);
      });

      it("keeps the selection when nothing was committed", async () => {
        commit.mockImplementation(() => Promise.reject(new Error("hook")));
        await commitChanges();
        expect(committedRoots()).toEqual(["/p"]);
        expect(inclusion()).toEqual(["hunks", true, false]);
      });
    });
  });
});
