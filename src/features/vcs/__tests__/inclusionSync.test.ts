import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangelistState, FileStatus } from "@/bindings";
import type { InclusionMessage } from "../inclusionSync";

// #9046: a diff window has its own commit store; inclusion travels between it and its project window.
const { emitTo, listeners, label } = vi.hoisted(() => ({
  emitTo: vi.fn(async (_to: string, _event: string, _payload: unknown) => {}),
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
  label: { current: "main" },
}));
vi.mock("@tauri-apps/api/event", () => ({ emitTo }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    listen: async (event: string, fn: (e: { payload: unknown }) => void) => {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  }),
  getAllWindows: async () => [{ label: "main" }, { label: "diff-main-1" }, { label: "diff-other-1" }],
}));
vi.mock("@/platform/ipc", async (orig) => ({ ...(await orig<object>()), isTauri: () => true }));
vi.mock("@/platform/auxWindow", async (orig) => ({
  ...(await orig<object>()),
  windowLabel: () => label.current,
}));

const { INCLUSION_EVENT, INCLUSION_REQUEST, changedEntries, installInclusionSync } = await import("../inclusionSync");
const { useCommit } = await import("../commitStore");
const { useVcs } = await import("../store");
const { initialChangelists, useChangelists } = await import("../changelists");

/** a.ts is in Changes, the active list; b.ts in Feature. */
const twoLists: ChangelistState = {
  lists: [
    { id: "default", name: "Changes", comment: "" },
    { id: "feature", name: "Feature", comment: "" },
  ],
  active: "default",
  files: { "a.ts": "default", "b.ts": "feature" },
};

const file = (path: string): FileStatus => ({
  path,
  relPath: path.slice(3),
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});

let uninstall = () => {};
beforeEach(() => {
  emitTo.mockClear();
  listeners.clear();
  useCommit.setState({ checks: new Map(), excludedHunks: new Map(), excludedHunkLines: new Map(), dialogList: null });
  useChangelists.setState({ state: initialChangelists() });
  useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"], kinds: { "/p": "git" }, status: [file("/p/a.ts")] });
});
afterEach(() => uninstall());

describe("commit inclusion between a project window and its diff windows", () => {
  it("lists the files whose inclusion changed", () => {
    const before = useCommit.getState();
    const after = {
      ...before,
      checks: new Map([["/p/a.ts", "hunks" as const]]),
      excludedHunks: new Map([["/p/a.ts", new Set(["k1"])]]),
    };
    expect(changedEntries(before, after)).toEqual([{ path: "/p/a.ts", check: "hunks", excluded: ["k1"], lines: null }]);
    expect(changedEntries(after, after)).toEqual([]);
  });

  it("answers a diff window with its inclusion and applies what the diff window changed", async () => {
    label.current = "main";
    useCommit.setState({ checks: new Map([["/p/a.ts", "none"]]) });
    uninstall = installInclusionSync(null);
    await vi.waitFor(() => expect(listeners.has(INCLUSION_REQUEST)).toBe(true));
    listeners.get(INCLUSION_REQUEST)!({ payload: { from: "diff-main-1" } });
    expect(emitTo).toHaveBeenCalledWith("diff-main-1", INCLUSION_EVENT, {
      from: "main",
      entries: [{ path: "/p/a.ts", check: "none", excluded: null, lines: null }],
    });

    emitTo.mockClear();
    listeners.get(INCLUSION_EVENT)!({
      payload: { from: "diff-main-1", entries: [{ path: "/p/a.ts", check: "hunks", excluded: ["k2"], lines: null }] },
    });
    expect(useCommit.getState().checks.get("/p/a.ts")).toBe("hunks");
    expect([...useCommit.getState().excludedHunks.get("/p/a.ts")!]).toEqual(["k2"]);
    // Not sent back.
    await Promise.resolve();
    expect(emitTo).not.toHaveBeenCalled();

    // A change in the project window reaches its own diff windows only.
    useCommit.setState({ checks: new Map([["/p/a.ts", "all"]]), excludedHunks: new Map() });
    await vi.waitFor(() => expect(emitTo).toHaveBeenCalledOnce());
    expect(emitTo.mock.calls[0]![0]).toBe("diff-main-1");
  });

  it("tells diff windows what the Commit dialog's changelist includes, when it is chosen or a window opens", async () => {
    label.current = "main";
    useChangelists.setState({ state: twoLists });
    useVcs.setState({ status: [file("/p/a.ts"), file("/p/b.ts")] });
    uninstall = installInclusionSync(null);
    await vi.waitFor(() => expect(listeners.has(INCLUSION_REQUEST)).toBe(true));
    const sent = () =>
      emitTo.mock.lastCall && (emitTo.mock.lastCall[2] as InclusionMessage).entries.map((e) => [e.path, e.check]);
    const changes = [
      ["/p/a.ts", "all"],
      ["/p/b.ts", "none"],
    ];
    const feature = [
      ["/p/a.ts", "none"],
      ["/p/b.ts", "all"],
    ];
    useCommit.setState({ dialogList: "feature" });
    await vi.waitFor(() => expect(sent()).toEqual(feature));
    emitTo.mockClear();
    listeners.get(INCLUSION_REQUEST)!({ payload: { from: "diff-main-1" } });
    expect(sent()).toEqual(feature);
    useCommit.setState({ dialogList: null });
    await vi.waitFor(() => expect(sent()).toEqual(changes));
  });

  it("sends a stored staged part as it is while the file lacks one of its sides", async () => {
    label.current = "main";
    useCommit.setState({ checks: new Map([["/p/a.ts", "staged"]]) });
    uninstall = installInclusionSync(null);
    await vi.waitFor(() => expect(listeners.has(INCLUSION_REQUEST)).toBe(true));
    listeners.get(INCLUSION_REQUEST)!({ payload: { from: "diff-main-1" } });
    expect((emitTo.mock.lastCall![2] as InclusionMessage).entries.map((e) => e.check)).toEqual(["staged"]);
  });

  it("asks its project window when a diff window opens and reports its own changes", async () => {
    label.current = "diff-main-1";
    uninstall = installInclusionSync("main");
    expect(emitTo).toHaveBeenCalledWith("main", INCLUSION_REQUEST, { from: "diff-main-1" });
    emitTo.mockClear();
    useCommit.setState({ checks: new Map([["/p/a.ts", "none"]]) });
    await vi.waitFor(() =>
      expect(emitTo).toHaveBeenCalledWith("main", INCLUSION_EVENT, {
        from: "diff-main-1",
        entries: [{ path: "/p/a.ts", check: "none", excluded: null, lines: null }],
      }),
    );
  });
});
