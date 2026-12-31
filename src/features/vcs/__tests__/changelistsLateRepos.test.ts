// A file keeps its changelist while its repository is not in the status (#8457): nested
// repositories are found some time after the project opened, and a repository can be away.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const vcsRoots = vi.fn();
const vcsStatus = vi.fn();
const vcsChangelistsLoad = vi.fn();
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      vcsRoots: () => vcsRoots(),
      vcsStatus: () => vcsStatus(),
      vcsBranchInfo: async () => ({ status: "ok", data: null }),
      vcsChangelistsLoad: () => vcsChangelistsLoad(),
      vcsChangelistsSave: async () => ({ status: "ok", data: null }),
    },
  };
});

import { useProject } from "@/platform/project";
import { installChangelists, useChangelists } from "../changelists";
import { refreshNow, useVcs } from "../store";

const root = (path: string, extra = {}) => ({ root: path, branchRoot: path, kind: "git", operation: null, ...extra });
const modified = (path: string) => ({ path, relPath: path, staged: null, unstaged: "modified", renamedFrom: null });
const answer = (roots: unknown[], files: string[]) => {
  vcsRoots.mockResolvedValue({ status: "ok", data: roots });
  vcsStatus.mockResolvedValue({ status: "ok", data: files.map(modified) });
};
const files = () => useChangelists.getState().state.files;

const saved = {
  lists: [
    { id: "default", name: "Changes", comment: "" },
    { id: "own", name: "Own", comment: "" },
  ],
  active: "default",
  files: { "a.ts": "own", "sub/b.ts": "own" },
};

let dispose = () => {};

beforeEach(async () => {
  vcsChangelistsLoad.mockResolvedValue({ status: "ok", data: saved });
  useProject.setState({ project: { root: "/p", name: "p" } as never });
  useVcs.setState({ available: true, root: "/p", roots: [], unavailableRoots: [], status: [], statusLoaded: false });
  dispose = installChangelists();
  await vi.waitFor(() => expect(useChangelists.getState().loaded).toBe(true));
});

afterEach(() => {
  dispose();
  useProject.setState({ project: null });
  useVcs.setState(useVcs.getInitialState(), true);
});

it("keeps the lists of a nested repository found after the project opened", async () => {
  answer([root("/p", { searching: true })], ["/p/a.ts"]);
  await refreshNow();
  await refreshNow();
  expect(files()).toEqual(saved.files);

  // The roots were read after the search ended, the status before it.
  answer([root("/p"), root("/p/sub")], ["/p/a.ts"]);
  await refreshNow();
  expect(files()).toEqual(saved.files);

  answer([root("/p"), root("/p/sub")], ["/p/a.ts", "/p/sub/b.ts"]);
  await refreshNow();
  expect(files()).toEqual(saved.files);

  // Committed: the file leaves its list.
  answer([root("/p"), root("/p/sub")], ["/p/a.ts"]);
  await refreshNow();
  expect(files()).toEqual({ "a.ts": "own" });
});

it("keeps the lists of a repository that is away", async () => {
  answer([root("/p"), root("/p/sub")], ["/p/a.ts", "/p/sub/b.ts"]);
  await refreshNow();
  answer([root("/p"), root("/p/sub", { unavailable: true })], ["/p/a.ts"]);
  await refreshNow();
  answer([root("/p"), root("/p/sub", { unavailable: true })], []);
  await refreshNow();
  expect(files()).toEqual({ "sub/b.ts": "own" });
});
