import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit, LogQuery } from "@/bindings";

const api = vi.hoisted(() => ({ log: vi.fn(), refs: vi.fn(), users: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLog: (repo: string | null, query: LogQuery) => api.log(repo, query),
      vcsLogRefs: () => api.refs(),
      vcsLogUsers: (repo: string | null) => api.users(repo),
      cancelRequest: () => Promise.resolve(undefined),
      vcsBranches: () => Promise.resolve({ status: "ok", data: [] }),
      vcsConfigGet: () => Promise.resolve({ status: "ok", data: null }),
    },
  };
});

import { emitLocalIdeEvent } from "@/platform/ipc";
import { fetchLogUsers, resetLogUsers } from "../log/logUsers";
import {
  emptyFilters,
  installGitLog,
  logState,
  openLogTab,
  reloadLog,
  selectGitTab,
  setLogFilters,
  useGitLog,
} from "../logStore";
import { useVcs } from "../store";

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const c = (id: string, author: string, parents: string[] = []): Commit => ({
  id,
  shortId: id,
  parents,
  refs: [],
  author,
  email: `${id}@example.com`,
  timeMs: 0,
  summary: id,
  message: id,
});

let stop: () => void;
beforeEach(() => {
  localStorage.clear();
  resetLogUsers();
  api.log.mockReset().mockResolvedValue(ok([]));
  api.refs.mockReset().mockResolvedValue(ok({}));
  api.users.mockReset().mockResolvedValue(ok(["Old Name <old@example.com>"]));
  useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"], branches: [] });
  useGitLog.setState({ shownLog: "log", tab: "log", logTabs: [], filters: { ...emptyFilters(), branches: ["HEAD"] } });
  stop = installGitLog();
});
afterEach(() => stop());

const mailmapEdited = async () => {
  emitLocalIdeEvent({ type: "mailmapChanged", root: "/repo" });
  await vi.waitFor(() => expect(useGitLog.getState().loading).toBe(false));
};

describe("a .mailmap edit (#9598)", () => {
  it("reloads a loaded page instead of keeping its rows", async () => {
    api.log.mockResolvedValue(ok([c("b", "Old Name", ["a"]), c("a", "Old Name")]));
    await reloadLog();
    api.log.mockClear().mockResolvedValue(ok([c("b", "New Name", ["a"]), c("a", "New Name")]));
    await mailmapEdited();
    expect(api.log).toHaveBeenCalledWith("/repo", expect.objectContaining({ stopAt: null }));
    expect(useGitLog.getState().commits.map((commit) => commit.author)).toEqual(["New Name", "New Name"]);
  });

  it("keeps fetching loaded rows when the refs move during the reload", async () => {
    api.log.mockResolvedValue(ok([c("b", "Old Name", ["a"]), c("a", "Old Name")]));
    await reloadLog();
    emitLocalIdeEvent({ type: "mailmapChanged", root: "/repo" });
    api.log.mockImplementation((_repo: string, query: LogQuery) =>
      Promise.resolve(
        ok(
          query.stopAt
            ? [c("n", "New Name", ["b"]), c("b", "New Name", ["a"])]
            : [c("n", "New Name", ["b"]), c("b", "New Name", ["a"]), c("a", "New Name")],
        ),
      ),
    );
    // A pull that also moved HEAD: the Log's refs refresh replaces the mailmap reload.
    await reloadLog({ preserve: true });
    await vi.waitFor(() => expect(useGitLog.getState().loading).toBe(false));
    expect(useGitLog.getState().commits.map((commit) => `${commit.id}:${commit.author}`)).toEqual([
      "n:New Name",
      "b:New Name",
      "a:New Name",
    ]);
  });

  it("runs the User filter again", async () => {
    setLogFilters({ authors: ["New Name <new@example.com>"] });
    await vi.waitFor(() => expect(useGitLog.getState().loading).toBe(false));
    api.log.mockClear().mockResolvedValue(ok([c("a", "New Name")]));
    await mailmapEdited();
    expect(api.log).toHaveBeenCalledWith("/repo", expect.objectContaining({ authors: ["New Name <new@example.com>"] }));
    expect(useGitLog.getState().commits.map((commit) => commit.id)).toEqual(["a"]);
  });

  it("leaves a Log of another repository alone", async () => {
    useVcs.setState({ roots: ["/a", "/b"] });
    setLogFilters({ repositories: ["/b"] });
    api.log.mockResolvedValue(ok([c("b1", "Someone")]));
    await vi.waitFor(() => expect(useGitLog.getState().commits.map((commit) => commit.id)).toEqual(["b1"]));
    api.log.mockClear();
    emitLocalIdeEvent({ type: "mailmapChanged", root: "/a" });
    await Promise.resolve();
    expect(api.log).not.toHaveBeenCalled();
    expect(useGitLog.getState().loading).toBe(false);
  });

  it("reloads a Log in another tab in place, keeping its selection", async () => {
    api.log.mockResolvedValue(ok([c("b", "Old Name", ["a"]), c("a", "Old Name")]));
    await reloadLog();
    useGitLog.setState({ selected: "a", selection: ["a"] });
    openLogTab("log", "Other");
    await vi.waitFor(() => expect(useGitLog.getState().loading).toBe(false));
    api.log.mockResolvedValue(ok([c("b", "New Name", ["a"]), c("a", "New Name")]));
    await mailmapEdited();
    await vi.waitFor(() =>
      expect(logState("log").commits.map((commit) => commit.author)).toEqual(["New Name", "New Name"]),
    );
    selectGitTab("log");
    expect(useGitLog.getState().selected).toBe("a");
    expect(useGitLog.getState().commits.map((commit) => commit.author)).toEqual(["New Name", "New Name"]);
  });

  it("leaves a Log of another repository in another tab alone", async () => {
    useVcs.setState({ roots: ["/a", "/b"] });
    setLogFilters({ repositories: ["/b"] });
    api.log.mockResolvedValue(ok([c("b1", "Someone")]));
    await vi.waitFor(() => expect(useGitLog.getState().commits.map((commit) => commit.id)).toEqual(["b1"]));
    useGitLog.setState({ selected: "b1", selection: ["b1"] });
    openLogTab("log", "Other", "toolWindow", ["/a"]);
    await vi.waitFor(() => expect(useGitLog.getState().loading).toBe(false));
    api.log.mockClear();
    emitLocalIdeEvent({ type: "mailmapChanged", root: "/a" });
    await vi.waitFor(() => expect(useGitLog.getState().loading).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.log.mock.calls.filter(([repo]) => repo === "/b")).toEqual([]);
    selectGitTab("log");
    expect(useGitLog.getState().selected).toBe("b1");
    expect(useGitLog.getState().commits.map((commit) => commit.id)).toEqual(["b1"]);
  });

  it.each(["/repo", null])("lists the authors again within five minutes for %s", async (repo) => {
    if (repo === null) useVcs.setState({ repo: null, roots: [] });
    expect(await fetchLogUsers(repo)).toEqual(["Old Name <old@example.com>"]);
    api.users.mockResolvedValue(ok(["New Name <new@example.com>"]));
    await mailmapEdited();
    expect(await fetchLogUsers(repo)).toEqual(["New Name <new@example.com>"]);
  });

  it("answers a caller still waiting from before the edit with the new list", async () => {
    let answer!: (users: unknown) => void;
    api.users.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const waiting = fetchLogUsers("/repo");
    await mailmapEdited();
    api.users.mockResolvedValue(ok(["New Name <new@example.com>"]));
    answer(ok(["Old Name <old@example.com>"]));
    expect(await waiting).toEqual(["New Name <new@example.com>"]);
    expect(await fetchLogUsers("/repo")).toEqual(["New Name <new@example.com>"]);
  });

  it("reloads a Log in another tab whose User filter matched nothing", async () => {
    setLogFilters({ authors: ["New Name <new@example.com>"] });
    await vi.waitFor(() => expect(useGitLog.getState().done).toBe(true));
    openLogTab("log", "Other");
    await vi.waitFor(() => expect(useGitLog.getState().loading).toBe(false));
    api.log.mockResolvedValue(ok([c("a", "New Name")]));
    await mailmapEdited();
    await vi.waitFor(() => expect(logState("log").commits.map((commit) => commit.id)).toEqual(["a"]));
  });
});
