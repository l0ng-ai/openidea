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

import { logTabLabel } from "../gitTabs";
import { LogScope } from "../LogScope";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import {
  closeLogTab,
  emptyFilters,
  installGitLog,
  openLogTab,
  recentLogFilters,
  reloadLog,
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
