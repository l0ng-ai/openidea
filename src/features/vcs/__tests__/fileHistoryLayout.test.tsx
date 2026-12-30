import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  kind: "file" as "file" | "dir",
  files: [{ path: "main.go", kind: "modified", oldPath: null }] as Array<{
    path: string;
    kind: string;
    oldPath: string | null;
  }>,
  commit: (id: string) => ({
    id,
    shortId: id,
    parents: [] as string[],
    refs: [] as string[],
    author: "Author",
    email: "a@example.com",
    summary: id,
    message: id,
    timeMs: 0,
  }),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      fsEntryKind: () => ok(api.kind),
      vcsLog: () => ok([api.commit("tip"), api.commit("base")]),
      vcsLogRefs: () => ok({}),
      vcsBranches: () => ok([]),
      vcsTags: () => ok([]),
      vcsBranchInfo: () => ok({ upstream: null }),
      vcsConfigGet: () => ok(null),
      vcsCommitFiles: () => ok(api.files),
      vcsLogDetails: () => ok({ message: "tip", containingBranches: ["main"] }),
      vcsDiffNumstat: () => ok([]),
    },
  };
});
// The diff itself is the DiffEditor's business: show which file it was given.
vi.mock("../DiffEditor", () => ({
  DiffEditor: ({ input }: { input: { path: string } }) => <div data-testid="file-diff">{input.path}</div>,
}));

import { LogView } from "../GitLog";
import { LogScope } from "../LogScope";
import { historyFileChanges } from "../logChanges";
import { DEFAULT_LOG_OPTIONS, type DiffLocation, parseLogOptions, useLogOptions } from "../logOptions";
import { emptyFilters, useGitLog } from "../logStore";
import { useVcs } from "../store";

const TAB = "history:/repo/main.go";

async function openHistory(target: string, selection = ["/repo\0tip"], revision?: string) {
  useGitLog.setState({
    shownLog: TAB,
    tab: TAB,
    logTabs: [{ id: TAB, kind: "history", target, revision, repo: "/repo" }],
    commits: [
      { ...api.commit("tip"), repo: "/repo" },
      { ...api.commit("base"), repo: "/repo" },
    ],
    done: true,
    filters: { ...emptyFilters(), path: target },
    selection,
    selected: selection[0] ?? null,
    loading: false,
    generation: useGitLog.getState().generation + 1,
  });
  render(
    <LogScope id={TAB}>
      <LogView />
    </LogScope>,
  );
  const list = await screen.findByRole("listbox", { name: "Commits" });
  await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
}

const panel = (id: string) => document.querySelector<HTMLElement>(`[data-panel][id="${id}"]`);

/** The panels of the group `id` sits in, and its orientation (`aria-orientation` of its separator). */
function splitAround(id: string) {
  const group = panel(id)?.parentElement;
  const children = [...(group?.children ?? [])];
  return {
    panels: children.filter((el) => el.hasAttribute("data-panel")).map((el) => el.id),
    orientation: children.find((el) => el.getAttribute("role") === "separator")?.getAttribute("aria-orientation"),
  };
}

const withPreview = (historyDiffLocation: DiffLocation, diffPreview = true) =>
  useLogOptions.setState({ historyDiffLocation, diffPreview });

beforeEach(() => {
  api.kind = "file";
  api.files = [{ path: "main.go", kind: "modified", oldPath: null }];
  localStorage.clear();
  useVcs.setState({
    root: "/repo",
    repo: "/repo",
    roots: ["/repo"],
    available: true,
    branchesLoaded: true,
    branches: [],
    branch: { head: "main", headCommit: "tip", upstream: null, ahead: 0, behind: 0, operation: null },
  });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS, showBranches: false, showDetails: true });
});

afterEach(() => {
  useGitLog.setState({ shownLog: "log", tab: "log", logTabs: [], commits: [], selection: [], selected: null });
});

describe("file history layout", () => {
  it("keeps the commit details below the revisions", async () => {
    await openHistory("/repo/main.go");
    await waitFor(() => expect(panel("details")).toBeTruthy());
    // A horizontal separator divides stacked panels.
    expect(splitAround("revisions")).toEqual({ panels: ["revisions", "details"], orientation: "horizontal" });
  });

  it("shows the selected revision's diff of the file to the right", async () => {
    withPreview("right");
    await openHistory("/repo/main.go");
    expect(splitAround("history")).toEqual({ panels: ["history", "diff"], orientation: "vertical" });
    expect(await within(panel("diff")!).findByTestId("file-diff")).toHaveTextContent("main.go");
    // The revisions and their details stay together on the left.
    expect(panel("history")!.contains(panel("details"))).toBe(true);
    // No second preview inside the details.
    expect(panel("preview")).toBeNull();
  });

  it("shows a file's history up to a commit as such although a folder has its path now", async () => {
    api.kind = "dir";
    withPreview("right");
    await openHistory("/repo/main.go", undefined, "tip");
    expect(await within(panel("diff")!).findByTestId("file-diff")).toHaveTextContent("main.go");
  });

  it("puts the diff below the history with the Bottom location", async () => {
    withPreview("bottom");
    await openHistory("/repo/main.go");
    expect(splitAround("history")).toEqual({ panels: ["history", "diff"], orientation: "horizontal" });
    expect(await within(panel("diff")!).findByTestId("file-diff")).toHaveTextContent("main.go");
  });

  it("shows the diff to the right by default, whatever the repository log's preview location", async () => {
    useLogOptions.setState({ diffLocation: "editor" });
    await openHistory("/repo/main.go");
    expect(splitAround("history")).toEqual({ panels: ["history", "diff"], orientation: "vertical" });
    expect(await within(panel("diff")!).findByTestId("file-diff")).toHaveTextContent("main.go");
  });

  it.each<[string, DiffLocation, boolean]>([
    ["the Editor location", "editor", true],
    ["the diff preview off", "right", false],
  ])("leaves the diff out of the history with %s", async (_, location, on) => {
    withPreview(location, on);
    await openHistory("/repo/main.go");
    expect(panel("diff")).toBeNull();
    expect(splitAround("revisions").panels).toEqual(["revisions", "details"]);
  });

  it("says the revision did not change the file", async () => {
    withPreview("right");
    api.files = [{ path: "README.md", kind: "modified", oldPath: null }];
    await openHistory("/repo/main.go");
    expect(await within(panel("diff")!).findByText("No changes")).toBeTruthy();
  });

  it("asks for a single revision when several are selected", async () => {
    withPreview("right");
    await openHistory("/repo/main.go", ["/repo\0tip", "/repo\0base"]);
    expect(within(panel("diff")!).getByText("Select a commit to view changes")).toBeTruthy();
  });

  it("restores the sizes saved for the diff split", async () => {
    withPreview("right");
    localStorage.setItem("openidea.vcs.fileHistoryDiffSplit.right", JSON.stringify({ history: 45, diff: 55 }));
    await openHistory("/repo/main.go");
    await waitFor(() => expect(panel("diff")!.style.flexGrow).toBe("55"));
  });

  it("keeps directory history on the repository log layout", async () => {
    withPreview("right");
    api.kind = "dir";
    await openHistory("/repo/src");
    await waitFor(() => expect(panel("commits")).toBeTruthy());
    expect(panel("revisions")).toBeNull();
    expect(panel("diff")).toBeNull();
  });
});

describe("historyFileChanges", () => {
  const changes = [
    { path: "src/new.go", oldPath: "src/old.go" },
    { path: "README.md", oldPath: null },
  ];
  it("finds the file by its current name or the name it had at that revision", () => {
    const commit = { ...api.commit("tip"), repo: "/repo" };
    expect(historyFileChanges(commit, "/repo/src/new.go", changes)).toEqual([changes[0]]);
    expect(historyFileChanges({ ...commit, historyPath: "src/old.go" }, "/repo/src/renamed.go", changes)).toEqual([
      changes[0],
    ]);
    expect(historyFileChanges(commit, "/repo/main.go", changes)).toEqual([]);
  });
});

describe("file history diff location option", () => {
  it("defaults to Right and keeps a saved location apart from the repository log's", () => {
    expect(parseLogOptions({}).historyDiffLocation).toBe("right");
    expect(parseLogOptions({ diffLocation: "bottom" }).historyDiffLocation).toBe("right");
    expect(parseLogOptions({ historyDiffLocation: "editor" })).toMatchObject({
      historyDiffLocation: "editor",
      diffLocation: "editor",
    });
    expect(parseLogOptions({ historyDiffLocation: "left" }).historyDiffLocation).toBe("right");
  });
});
