import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ lists: vi.fn(), create: vi.fn(), move: vi.fn(), notify: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: async (p: Promise<unknown>) => p,
    commands: {
      ...real.commands,
      vcsBackendChangelists: ipc.lists,
      vcsBackendChangelistCreate: ipc.create,
      vcsBackendChangelistMove: ipc.move,
    },
  };
});
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: ipc.notify, expire: vi.fn() }),
}));

import type { FileStatus } from "@/bindings";
import { installBackendChangelists } from "../backendChangelists";
import { DEFAULT_LIST_ID, initialChangelists, useChangelists } from "../changelists";
import { useVcs } from "../store";

const file = (path: string): FileStatus => ({
  path,
  relPath: path.slice(3),
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});

beforeEach(() => {
  ipc.lists.mockResolvedValue([]);
  ipc.create.mockImplementation(async (_root: string, name: string) => `list:${name}`);
  useVcs.setState({
    root: "/p",
    roots: ["/p/a", "/p/b"],
    kinds: { "/p/a": "subversion", "/p/b": "subversion" },
    statusLoaded: true,
    status: [file("/p/a/x.txt"), file("/p/b/y.txt")],
  });
  const state = initialChangelists();
  useChangelists.setState({
    loaded: true,
    state: {
      ...state,
      lists: [...state.lists, { id: "ui", name: "ui", comment: "" }],
      files: {},
    },
  });
});

afterEach(() => {
  vi.clearAllMocks();
  useVcs.setState({ roots: [], kinds: {}, status: [], statusLoaded: false });
});

describe("writing the IDE's changelists to working copies", () => {
  it("keeps a row the working copy does not take into a list (a folder) in the IDE's list", async () => {
    // svn takes the file into the list and leaves the folder's own row out.
    const inList = new Set<string>();
    ipc.lists.mockImplementation(async (root: string) =>
      root === "/p/a" && inList.size ? [{ id: "list:ui", name: "ui", comment: "", files: [...inList] }] : [],
    );
    ipc.move.mockImplementation(async (paths: string[]) => {
      for (const path of paths) if (!path.endsWith("/dir")) inList.add(path);
    });
    useVcs.setState({ status: [file("/p/a/x.txt"), file("/p/a/dir")] });
    const dispose = installBackendChangelists();
    try {
      await vi.waitFor(() => expect(ipc.lists).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      useChangelists.setState((s) => ({ state: { ...s.state, files: { "a/x.txt": "ui", "a/dir": "ui" } } }));
      await vi.waitFor(() => expect(ipc.move).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      // The next looks: the folder stays in the IDE's list, and is not moved again.
      useVcs.setState({ status: [file("/p/a/x.txt"), file("/p/a/dir")] });
      await new Promise((r) => setTimeout(r, 20));
      useVcs.setState({ status: [file("/p/a/x.txt"), file("/p/a/dir")] });
      await new Promise((r) => setTimeout(r, 20));
      expect(useChangelists.getState().state.files).toMatchObject({ "a/x.txt": "ui", "a/dir": "ui" });
      expect(ipc.move).toHaveBeenCalledTimes(1);
      expect(ipc.notify).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("tries a failed move again when another move into the same working copy went through (Review #3)", async () => {
    // Working copy a: x.txt goes to "ui", z.txt to "other", which fails once.
    useVcs.setState({ status: [file("/p/a/x.txt"), file("/p/a/z.txt")] });
    useChangelists.setState((s) => ({
      state: { ...s.state, lists: [...s.state.lists, { id: "other", name: "other", comment: "" }] },
    }));
    const inList = new Map<string, string>();
    ipc.lists.mockImplementation(async (root: string) =>
      root === "/p/a"
        ? [...new Set(inList.values())].map((name) => ({
            id: `list:${name}`,
            name,
            comment: "",
            files: [...inList].filter(([, n]) => n === name).map(([p]) => p),
          }))
        : [],
    );
    let fail = true;
    ipc.move.mockImplementation(async (paths: string[], id: string) => {
      if (id === "list:other" && fail) throw new Error("the working copy is locked");
      for (const path of paths) inList.set(path, id.slice(5));
    });
    const dispose = installBackendChangelists();
    try {
      await vi.waitFor(() => expect(ipc.lists).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      useChangelists.setState((s) => ({ state: { ...s.state, files: { "a/x.txt": "ui", "a/z.txt": "other" } } }));
      await vi.waitFor(() => expect(ipc.move).toHaveBeenCalledTimes(2));
      await new Promise((r) => setTimeout(r, 20));
      // The next look moves z.txt again, now that the working copy takes it.
      fail = false;
      ipc.move.mockClear();
      useVcs.setState({ status: [file("/p/a/x.txt"), file("/p/a/z.txt")] });
      await vi.waitFor(() => expect(ipc.move).toHaveBeenCalledWith(["/p/a/z.txt"], "list:other"));
      await vi.waitFor(() => expect(inList.get("/p/a/z.txt")).toBe("other"));
    } finally {
      dispose();
    }
  });

  it("moves the other working copy's files when one move fails, says so once, and retries", async () => {
    // Working copy a refuses (locked); b takes its file.
    ipc.move.mockImplementation(async (paths: string[]) => {
      if (paths[0]!.startsWith("/p/a/")) throw new Error("the working copy is locked");
    });
    const dispose = installBackendChangelists();
    try {
      // The first look takes the working copies as they are; then both files go to "ui".
      await vi.waitFor(() => expect(ipc.lists).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      useChangelists.setState((s) => ({ state: { ...s.state, files: { "a/x.txt": "ui", "b/y.txt": "ui" } } }));
      await vi.waitFor(() => expect(ipc.move).toHaveBeenCalledTimes(2));
      expect(ipc.move.mock.calls.map(([paths, id]) => [paths, id])).toEqual(
        expect.arrayContaining([
          [["/p/a/x.txt"], "list:ui"],
          [["/p/b/y.txt"], "list:ui"],
        ]),
      );
      await vi.waitFor(() => expect(ipc.notify).toHaveBeenCalledTimes(1));
      expect(ipc.notify.mock.calls[0]![0].body).toContain("locked");

      // The next look: b now has its file in the list; a's move is tried again, not said again.
      ipc.lists.mockImplementation(async (root: string) =>
        root === "/p/b" ? [{ id: "list:ui", name: "ui", comment: "", files: ["/p/b/y.txt"] }] : [],
      );
      ipc.move.mockClear();
      useVcs.setState({ status: [file("/p/a/x.txt"), file("/p/b/y.txt")] });
      await vi.waitFor(() => expect(ipc.move).toHaveBeenCalledTimes(1));
      expect(ipc.move.mock.calls[0]![0]).toEqual(["/p/a/x.txt"]);
      expect(ipc.notify).toHaveBeenCalledTimes(1);
      expect(useChangelists.getState().state.files?.["a/x.txt"]).toBe("ui");
      expect(DEFAULT_LIST_ID).toBe("default");
    } finally {
      dispose();
    }
  });

  it("keeps a folder row assigned to another changelist across an IDE restart", async () => {
    // Re-mounting installBackendChangelists simulates restarting the IDE with persisted changelists.
    const folder: FileStatus = { ...file("/p/a"), dir: true };
    useVcs.setState({
      root: "/p/a",
      roots: ["/p/a"],
      kinds: { "/p/a": "subversion" },
      statusLoaded: true,
      status: [folder, file("/p/a/x.txt")],
    });
    const state = initialChangelists();
    useChangelists.setState({
      loaded: true,
      state: {
        ...state,
        lists: [...state.lists, { id: "ui", name: "ui", comment: "" }],
        files: { "/p/a": "ui", "x.txt": "ui" },
      },
    });
    ipc.lists.mockResolvedValue([{ id: "list:ui", name: "ui", comment: "", files: ["/p/a/x.txt"] }]);
    const dispose = installBackendChangelists();
    try {
      await vi.waitFor(() => expect(ipc.lists).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(useChangelists.getState().state.files).toEqual({ "/p/a": "ui", "x.txt": "ui" });
      expect(ipc.move).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
