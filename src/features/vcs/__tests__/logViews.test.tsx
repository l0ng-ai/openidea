import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const empty = () => Promise.resolve({ status: "ok" as const, data: [] });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLog: empty,
      vcsBranches: empty,
      vcsBranchInfo: () => Promise.resolve({ status: "ok", data: { upstream: null } }),
      vcsConfigGet: () => Promise.resolve({ status: "ok", data: null }),
    },
  };
});

import { commands } from "@/platform/ipc";
import { type EditorService, provideEditorService } from "@/workbench/contributions";
import { gitTabs, logTabLabel, shownTab } from "../gitTabs";
import { LogScope } from "../LogScope";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import {
  closeLogTab,
  emptyFilters,
  goToRef,
  installGitLog,
  openLogTab,
  recentLogFilters,
  reloadLog,
  revealCommit,
  selectGitTab,
  setLogBranches,
  setLogFilters,
  updateLogOptions,
  useGitLog,
} from "../logStore";
import { useVcs } from "../store";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"] });
  useGitLog.setState({
    shownLog: "log",
    tab: "log",
    logTabs: [],
    commits: [],
    filters: emptyFilters(),
    selection: [],
    selected: null,
    done: true,
    generation: useGitLog.getState().generation + 1,
  });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS });
});

afterEach(async () => {
  provideEditorService(undefined);
  for (const tab of useGitLog.getState().logTabs) closeLogTab(tab.id);
  await reloadLog();
});

function Probe({ name }: { name: string }) {
  const text = useGitLog((s) => s.filters.text);
  const longEdges = useLogOptions((s) => s.longEdges);
  return (
    <button
      onClick={() => setLogFilters({ text: `${name} edited` })}
    >{`${name}: ${text} / long edges ${longEdges}`}</button>
  );
}

describe("independent log views", () => {
  it("shows only affected changes in new history tabs and keeps the choice when reused", () => {
    const file = openLogTab("history", "/repo/src/a.ts");
    expect(useLogOptions.getState().showOnlyAffected).toBe(true);
    updateLogOptions({ showOnlyAffected: false });

    openLogTab("history", "/repo/src");
    expect(useLogOptions.getState().showOnlyAffected).toBe(true);
    selectGitTab("log");
    expect(useLogOptions.getState().showOnlyAffected).toBe(false);

    expect(openLogTab("history", "/repo/src/a.ts")).toBe(file);
    expect(useLogOptions.getState().showOnlyAffected).toBe(false);
  });

  it("turns a history tab into a log of its repository when its path is cleared", () => {
    const id = openLogTab("history", "/repo/src");
    const label = () => logTabLabel(useGitLog.getState().logTabs.find((tab) => tab.id === id)!);
    setLogFilters({ path: null, paths: ["/repo/src/a.ts"] });
    expect(label()).toBe("History: src");
    setLogFilters({ path: null, paths: [] });
    expect(label()).toBe("Log: repo");
    expect(useGitLog.getState().tab).toBe(id);
    // The folder's history opens again in a tab of its own.
    expect(openLogTab("history", "/repo/src")).not.toBe(id);
  });

  it.each([
    ["Go to Hash", "/repo/src/a.ts", (id: string) => goToRef(id)],
    ["Extract Selected Changes", "/repo/src/a.ts", (id: string, tab: string) => revealCommit(id, "/repo", tab)],
    // The rule has no exception for the repository's own folder.
    ["Go to Hash", "/repo", (id: string) => goToRef(id)],
  ])("turns a history tab into a log when %s leaves %s for a commit it doesn't list", async (_, path, go) => {
    const left = openLogTab("history", path);
    const outside = {
      id: "b".repeat(40),
      shortId: "bbbbbbbb",
      parents: [],
      refs: [],
      author: "A",
      email: "a@example.com",
      committer: "A",
      committerEmail: "a@example.com",
      timeMs: 1,
      commitTimeMs: 1,
      summary: "Other",
      message: "Other",
      messageTruncated: false,
    };
    // Only the log without filters has the commit.
    const log = vi
      .spyOn(commands, "vcsLog")
      .mockImplementation((_repo, query) =>
        Promise.resolve({ status: "ok", data: query.path || query.paths?.length ? [] : [outside] }),
      );
    await reloadLog();
    await go(outside.id, left);
    log.mockRestore();
    expect(useGitLog.getState().selected).toContain(outside.id);
    expect(useGitLog.getState().logTabs.map(logTabLabel)).toEqual(["Log: repo"]);

    const again = openLogTab("history", path);
    expect(useGitLog.getState().filters.path).toBe(path);
    expect(openLogTab("history", path)).toBe(again);
    expect(useGitLog.getState().logTabs).toHaveLength(2);
  });

  it("opens a history again after its tab was filtered by another path, and keeps that tab", () => {
    const narrowed = openLogTab("history", "/repo/src");
    setLogFilters({ path: null, paths: ["/repo/src/a.ts"] });
    const folder = openLogTab("history", "/repo/src");
    expect(folder).not.toBe(narrowed);
    expect(useGitLog.getState().filters.path).toBe("/repo/src");
    // Filters other than the path stay with the history they narrow.
    setLogFilters({ text: "docs" });
    selectGitTab(narrowed);
    expect(useGitLog.getState().filters.paths).toEqual(["/repo/src/a.ts"]);
    expect(openLogTab("history", "/repo/src")).toBe(folder);
    expect(useGitLog.getState().filters).toMatchObject({ path: "/repo/src", text: "docs" });
    // The Paths filter may name the same folder again.
    setLogFilters({ path: null, paths: ["/repo/src"] });
    expect(openLogTab("history", "/repo/src")).toBe(folder);
  });

  it("shows a file's history where it was asked for, not in a tab open elsewhere", () => {
    const openInput = vi.fn(() => Promise.resolve());
    provideEditorService({ openInput } as unknown as EditorService);
    const inEditor = openLogTab("history", "/repo/src/a.ts", "editor");
    const inToolWindow = openLogTab("history", "/repo/src/a.ts");
    expect(inToolWindow).not.toBe(inEditor);
    const { tab, logTabs } = useGitLog.getState();
    const shown = gitTabs({ modal: false, combine: false, shelfCount: 0, stashCount: 0, tab, logTabs });
    expect(shownTab(tab, shown, false)).toBe(inToolWindow);
    expect(openLogTab("history", "/repo/src/a.ts", "editor")).toBe(inEditor);
    expect(openInput).toHaveBeenCalledTimes(2);
    expect(useGitLog.getState().tab).toBe(inToolWindow);
  });

  it("brings an external log open in the editor back there", () => {
    const openInput = vi.fn(() => Promise.resolve());
    provideEditorService({ openInput } as unknown as EditorService);
    const external = openLogTab("external", "/other", "editor", ["/other"]);
    selectGitTab("log");
    expect(openLogTab("external", "/other", "editor", ["/other"])).toBe(external);
    expect(openInput).toHaveBeenCalledTimes(2);
    expect(useGitLog.getState().tab).toBe("log");
  });

  it("restores a history tab that 0.1.62 saved without its path as a log of its repository", () => {
    const off = installGitLog();
    openLogTab("history", "/repo/src/a.ts");
    useVcs.setState({ root: "/another", repo: "/another", roots: ["/another"] });
    const key = "openidea.vcs.logSession.v1:/repo";
    const session = JSON.parse(localStorage.getItem(key)!);
    for (const view of session.views) view.filters.path = null;
    localStorage.setItem(key, JSON.stringify(session));
    useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"] });
    off();
    expect(useGitLog.getState().logTabs.map(logTabLabel)).toEqual(["Log: repo"]);
    openLogTab("history", "/repo/src/a.ts");
    expect(useGitLog.getState().filters.path).toBe("/repo/src/a.ts");
    expect(useGitLog.getState().logTabs).toHaveLength(2);
  });

  it("reuses a history opened before the repositories were known until they are", () => {
    useVcs.setState({ root: "/repo", repo: "/repo", roots: [] });
    const early = openLogTab("history", "/repo/src/a.ts");
    expect(openLogTab("history", "/repo/src/a.ts")).toBe(early);
    useVcs.setState({ roots: ["/repo"] });
    const known = openLogTab("history", "/repo/src/a.ts");
    expect(useGitLog.getState().filters.path).toBe("/repo/src/a.ts");
    expect(openLogTab("history", "/repo/src/a.ts")).toBe(known);
    expect(useGitLog.getState().logTabs).toHaveLength(2);
  });

  it("keeps both scopes visible and activates the target before applying an edit", async () => {
    setLogFilters({ text: "main" });
    const other = openLogTab("log", "Other");
    setLogFilters({ text: "other" });
    updateLogOptions({ longEdges: true });
    selectGitTab("log");
    render(
      <>
        <LogScope id="log">
          <Probe name="main" />
        </LogScope>
        <LogScope id={other}>
          <Probe name="other" />
        </LogScope>
      </>,
    );
    expect(screen.getByText("main: main / long edges false")).toBeInTheDocument();
    expect(screen.getByText("other: other / long edges true")).toBeInTheDocument();
    const button = screen.getByText("other: other / long edges true");
    await act(async () => {
      fireEvent.pointerDown(button);
      fireEvent.click(button);
    });
    expect(useGitLog.getState().shownLog).toBe(other);
    expect(screen.getByText("main: main / long edges false")).toBeInTheDocument();
    expect(screen.getByText("other: other edited / long edges true")).toBeInTheDocument();
  });

  it("restores each tab's filters and options after leaving and reopening the project", async () => {
    const off = installGitLog();
    setLogFilters({ text: "main" });
    const other = openLogTab("log", "Other");
    setLogFilters({ paths: ["/repo/src"], branches: ["feature/.*"] });
    useGitLog.setState({
      fragments: {
        expanded: new Set(["/repo\0expanded"]),
        collapsed: new Set(["/repo\0collapsed"]),
        merges: new Set(["/repo\0merge"]),
      },
      selected: "/repo\0expanded",
      selection: ["/repo\0expanded"],
    });
    updateLogOptions({ longEdges: true, diffLocation: "bottom" });
    selectGitTab("log");
    expect(useLogOptions.getState()).toMatchObject({ longEdges: false, diffLocation: "bottom" });
    await reloadLog();
    useVcs.setState({ root: "/another", repo: "/another", roots: ["/another"] });
    useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"] });
    expect(useGitLog.getState().filters.text).toBe("main");
    expect(useGitLog.getState().fragments.expanded.size).toBe(0);
    selectGitTab(other);
    expect(useGitLog.getState().filters).toMatchObject({ paths: ["/repo/src"], branches: ["feature/.*"] });
    expect(useLogOptions.getState()).toMatchObject({ longEdges: true, diffLocation: "bottom" });
    expect([...useGitLog.getState().fragments.expanded]).toEqual(["/repo\0expanded"]);
    expect([...useGitLog.getState().fragments.collapsed]).toEqual(["/repo\0collapsed"]);
    expect([...useGitLog.getState().fragments.merges]).toEqual(["/repo\0merge"]);
    expect(useGitLog.getState().selection).toEqual(["/repo\0expanded"]);
    off();
  });

  it("remembers branch-only filters and clears a range when a named branch replaces it", async () => {
    setLogBranches(["main..feature"]);
    await reloadLog();
    expect(useGitLog.getState().filters).toMatchObject({ range: "main..feature", branches: [] });
    setLogFilters({ branches: ["main"] });
    await reloadLog();
    expect(useGitLog.getState().filters.range).toBeNull();
    setLogBranches(["feature"]);
    await reloadLog();
    expect(recentLogFilters()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branches: ["main"] }),
        expect.objectContaining({ range: "main..feature" }),
      ]),
    );
  });
});
