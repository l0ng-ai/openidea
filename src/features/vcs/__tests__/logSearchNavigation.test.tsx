import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch, Commit, LogQuery } from "@/bindings";
import { getAction } from "@/platform/actions";
import { provideNotificationService, provideToolWindowService } from "@/workbench/contributions";
import { VcsDialogHost } from "../dialogs";
import { registerHistoryActions } from "../historyActions";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import { emptyFilters, goToRef, openLogTab, speedSearchLog, useGitLog } from "../logStore";
import { commitKey } from "../multiRoot";
import { chooseRepositoryRevision } from "../RevisionChooser";
import { useVcs } from "../store";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });

const api = vi.hoisted(() => ({
  log: vi.fn(),
  branches: vi.fn(),
  tags: vi.fn(),
  configGet: vi.fn(),
  cancel: vi.fn(),
  choose: vi.fn(),
}));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    vcsLog: api.log,
    vcsBranches: api.branches,
    vcsTags: api.tags,
    vcsConfigGet: api.configGet,
    cancelRequest: api.cancel,
  },
}));

vi.mock("../CommitChooser", () => ({
  chooseLogCommit: api.choose,
}));

const branch = (name: string, current = false): Branch => ({
  name,
  current,
  remote: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  commit: undefined,
  lastCommitMs: null,
});

const commit = (id: string, summary = id): Commit => ({
  id,
  shortId: id.slice(0, 7),
  summary,
  message: summary,
  author: "Alice",
  email: "alice@example.com",
  timeMs: 1_700_000_000_000,
  commitTimeMs: 1_700_000_000_000,
  parents: [],
  refs: [],
});

let disposeActions: (() => void) | undefined;
const notify = vi.fn();

beforeEach(() => {
  api.log.mockReset().mockResolvedValue(ok([]));
  api.branches.mockReset().mockImplementation(async (repo: string | null) => {
    if (repo === "/repoA") return ok([branch("main", true), branch("feature-1")]);
    if (repo === "/repoB") return ok([branch("main", true), branch("develop")]);
    return ok([branch("main", true)]);
  });
  api.tags.mockReset().mockResolvedValue(ok([]));
  api.configGet.mockReset().mockResolvedValue(ok(null));
  api.cancel.mockReset().mockResolvedValue(undefined);
  api.choose.mockReset();
  notify.mockReset();
  provideNotificationService({ notify });
  provideToolWindowService({ show: vi.fn() } as never);
  useLogOptions.setState(DEFAULT_LOG_OPTIONS);
  useVcs.setState({
    root: "/repoA",
    repo: "/repoA",
    roots: ["/repoA", "/repoB"],
    branches: [],
    heads: {},
    kinds: { "/repoA": "git", "/repoB": "git" },
  });
  useGitLog.setState({
    filters: emptyFilters(),
    seek: null,
    commits: [],
    loading: false,
    done: false,
    error: null,
    selected: null,
    selection: [],
    tab: "log",
    logTabs: [],
    shownLog: "log",
    branchScope: null,
    generation: 1,
    cherryHighlight: null,
  });
  disposeActions = registerHistoryActions();
});

afterEach(() => {
  disposeActions?.();
  disposeActions = undefined;
});

describe("Git Log search and navigation", () => {
  it("skips leading repository section headers on Enter in multi-root Go to Hash/Branch/Tag", async () => {
    render(<VcsDialogHost />);
    const pending = chooseRepositoryRevision("Go to Hash/Branch/Tag", {
      tags: true,
      repositories: ["/repoA", "/repoB"],
    });

    const input = await screen.findByRole("textbox", { name: "Revision" });
    await waitFor(() => expect(screen.getByText("feature-1")).toBeInTheDocument());

    // Filtering out "HEAD" leaves repoA's section header at index 0.
    fireEvent.change(input, { target: { value: "feat" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await expect(pending).resolves.toMatchObject({ rev: "feature-1", repositories: ["/repoA"] });
  });

  it("jumps directly to the chosen repository in multi-root Go to Hash/Branch/Tag without a second prompt", async () => {
    render(<VcsDialogHost />);
    const targetB = commit("bbbbbbb1", "repoB main");
    const targetA = commit("aaaaaaa1", "repoA main");
    api.log.mockImplementation(async (repo: string | null, q: LogQuery) => {
      if (repo === "/repoB") return ok([targetB]);
      if (repo === "/repoA") return ok([targetA]);
      if (q.branch === "main") return ok([targetA]);
      return ok([]);
    });

    const run = getAction("vcs.log.goToRef")!.run({ ctx: {} });
    const input = await screen.findByRole("textbox", { name: "Revision" });
    await waitFor(() => expect(screen.getByText("develop")).toBeInTheDocument());

    // Pick the repoB-specific "main" row (the third "main": shared, repoA, repoB).
    const mains = screen.getAllByText("main");
    fireEvent.click(mains[mains.length - 1]!);
    fireEvent.keyDown(input, { key: "Enter" });
    // Clicking activates directly in List; settle the action.
    await run;

    expect(api.choose).not.toHaveBeenCalled();
    expect(useGitLog.getState().selected).toBe(commitKey({ ...targetB, repo: "/repoB" }));
  });

  it("passes active log filters during speed search and seeks without clearing them", async () => {
    useVcs.setState({ root: "/repoA", repo: "/repoA", roots: ["/repoA"], kinds: { "/repoA": "git" } });
    const date = { after: 1_690_000_000_000, before: 1_710_000_000_000, label: "Custom" };
    const filters = {
      ...emptyFilters(),
      branches: ["main"],
      text: "auth",
      path: "/repoA/src/auth.ts",
      date,
    };
    const loaded = commit("11111111", "loaded commit");
    const deepMatch = commit("99999999", "needle match");
    useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS, firstParent: true, noMerges: true });
    useGitLog.setState({
      filters,
      commits: [{ ...loaded, repo: "/repoA" }],
      done: false,
    });

    const queries: LogQuery[] = [];
    api.log.mockImplementation(async (_repo: string | null, q: LogQuery) => {
      queries.push(q);
      if (q.speedSearch === "needle") return ok([deepMatch]);
      if (q.seek === deepMatch.id) return ok([deepMatch]);
      return ok([loaded]);
    });

    expect(await speedSearchLog("needle", ["author", "hash"])).toBe(true);
    expect(queries[0]).toMatchObject({
      speedSearch: "needle",
      branches: ["main"],
      text: "auth",
      path: "/repoA/src/auth.ts",
      firstParent: true,
      noMerges: true,
      sinceMs: date.after,
      untilMs: date.before,
    });
    expect(useGitLog.getState().selected).toBe(commitKey({ ...deepMatch, repo: "/repoA" }));
    expect(useGitLog.getState().filters).toEqual(filters);
  });

  it("clears stale seek state when goToRef fails on a comparison tab", async () => {
    useVcs.setState({ root: "/repoA", repo: "/repoA", roots: ["/repoA"], kinds: { "/repoA": "git" } });
    const other = commit("deadbeef", "outside comparison");
    const tabId = openLogTab("log", "Compare", "toolWindow", ["/repoA"]);
    useGitLog.setState((s) => ({
      logTabs: s.logTabs.map((t) => (t.id === tabId ? { ...t, comparison: { from: "a", to: "b" } } : t)),
      commits: [{ ...commit("22222222", "in range"), repo: "/repoA" }],
      done: true,
    }));
    api.log.mockImplementation(async (_repo: string | null, q: LogQuery) => {
      if (q.branch === other.id) return ok([other]);
      return ok([commit("22222222", "in range")]);
    });

    expect(await goToRef(other.id, "/repoA")).toBe(false);
    expect(useGitLog.getState().seek).toBeNull();
  });
});
