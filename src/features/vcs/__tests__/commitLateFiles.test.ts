import { beforeEach, describe, expect, it, vi } from "vitest";

const commit = vi.hoisted(() => vi.fn());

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
      vcsCommit: commit.mockImplementation(() => ok("commit1")),
      vcsConfigGet: () => ok("configured"),
    },
  };
});

import type { FileStatus } from "@/bindings";
import { _emitEditorEvent } from "@/editor/api";
import { commitChanges } from "../changeOps";
import { useCommit } from "../commitStore";
import * as vcsOps from "../ops";
import { useVcs } from "../store";

const changed = (path: string, unstaged: FileStatus["unstaged"] = "modified"): FileStatus => ({
  path,
  relPath: path.replace(/^\/[^/]+\//, ""),
  staged: null,
  unstaged,
  renamedFrom: null,
});
const a = changed("/p/a.ts");
const b = changed("/p/b.ts");

describe("a change that appears while Commit runs (#13189)", () => {
  /** What Commit's save does: the status read after it shows `late` too. */
  const onSave = (late: FileStatus[], save?: (written?: Set<string>) => void) =>
    vi.spyOn(vcsOps, "saveAll").mockImplementation(async (written) => {
      save?.(written);
      useVcs.setState({ status: [a, ...late] });
    });
  const staged = () => commit.mock.calls.flatMap((args) => args[2].stage as string[]);

  beforeEach(() => {
    localStorage.clear();
    commit.mockClear();
    useVcs.setState({
      available: false,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      status: [a],
      branch: null,
      operations: {},
    });
    useCommit.setState({ message: "Fix it", amend: false, checks: new Map(), checkResult: null });
  });

  it("leaves a file another program changed out of the commit", async () => {
    onSave([b]);
    expect(await commitChanges()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(staged()).toEqual([a.path]);
    // It stays in the list for the next commit, without an exclusion to keep it hidden.
    expect(useCommit.getState().checks.has(b.path)).toBe(false);
  });

  it("takes a file Commit's own save wrote into the commit", async () => {
    // The user typed in a file with no status entry yet; Commit saved it before committing.
    onSave([b], (written) => written?.add(b.path));
    await commitChanges();
    expect(staged()).toEqual([a.path, b.path]);
  });

  it("takes a file an autosave was writing at the press into the commit", async () => {
    onSave([b], () => _emitEditorEvent({ type: "docSaved", doc: 1, path: b.path }));
    await commitChanges();
    expect(staged()).toEqual([a.path, b.path]);
  });

  it("keeps a file the user unchecked out of the commit when Commit saves it", async () => {
    useVcs.setState({ status: [a, b] });
    useCommit.setState({ checks: new Map([[b.path, "none"]]) });
    onSave([b], (written) => written?.add(b.path));
    await commitChanges();
    expect(staged()).toEqual([a.path]);
  });

  it("takes both sides of a rename Git reports as a deletion and an addition", async () => {
    const parts = [
      changed("/p/old.ts", "deleted"),
      { ...changed("/p/new.ts"), staged: "added" as const, unstaged: null },
    ];
    onSave(parts);
    await commitChanges();
    // The addition is in the index already: the commit takes it unless it is excluded.
    expect(staged()).toEqual([a.path, "/p/old.ts"]);
    expect(commit.mock.calls[0]?.[2].exclude).toEqual([]);
  });

  it("takes a submodule that holds a saved file into the commit", async () => {
    onSave([changed("/p/sub")], (written) => written?.add("/p/sub/c.ts"));
    await commitChanges();
    expect(staged()).toEqual([a.path, "/p/sub"]);
  });

  it("takes the changes of a repository found since the press into the commit", async () => {
    onSave([changed("/q/d.ts")], () => useVcs.setState({ roots: ["/p", "/q"] }));
    await commitChanges();
    expect(staged().toSorted()).toEqual([a.path, "/q/d.ts"]);
  });
});
