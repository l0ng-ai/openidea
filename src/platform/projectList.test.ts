import { expect, it } from "vitest";
import { groupProjects } from "./projectList";

it("keeps open projects missing from history and groups by location across devices", () => {
  const a = { name: "app", root: "/work/app", current: false, remote: null };
  const remote = { ...a, remote: { kind: "ssh", config: "dev" } as const };
  const local = { name: "my app", path: a.root, openedAtMs: 10, branch: "main" };
  const closed = { ...local, path: "/other/app" };
  const recent = [closed, local];
  const groups = groupProjects(recent, [a, remote, { ...a, current: true }]);
  expect(groups.open).toEqual([local, { path: "ssh://dev/work/app", name: "app", branch: null, openedAtMs: null }]);
  expect(groups.recent).toEqual([closed]);
  expect(groupProjects(recent, []).recent).toEqual(recent);
});

it("matches open windows against recent history across Windows separator variants", () => {
  const win = { name: "demo", root: "D:\\work\\demo", current: true, remote: null };
  const forward = { name: "demo", path: "D:/work/demo", openedAtMs: 10, branch: "main" };
  const backslash = { name: "demo", path: "D:\\work\\demo", openedAtMs: 11, branch: "main" };

  const forwardGroups = groupProjects([forward], [win]);
  expect(forwardGroups.open).toEqual([forward]);
  expect(forwardGroups.recent).toEqual([]);

  const backslashGroups = groupProjects([backslash], [win]);
  expect(backslashGroups.open).toEqual([backslash]);
  expect(backslashGroups.recent).toEqual([]);
});

it("keeps the newest recent-history entry when separators differ within history", () => {
  const older = { name: "demo", path: "D:\\work\\demo", openedAtMs: 10, branch: "main" };
  const newer = { name: "demo", path: "D:/work/demo", openedAtMs: 20, branch: "main" };
  const groups = groupProjects([older, newer], []);
  expect(groups.recent).toEqual([newer]);
});

it("still treats differently-cased POSIX paths as distinct locations", () => {
  const lower = { name: "demo", root: "/work/demo", current: true, remote: null };
  const upper = { name: "demo", path: "/Work/Demo", openedAtMs: 10, branch: "main" };
  const groups = groupProjects([upper], [lower]);
  expect(groups.open).toEqual([{ path: "/work/demo", name: "demo", branch: null, openedAtMs: null }]);
  expect(groups.recent).toEqual([upper]);
});

it("keeps literal backslashes distinct in POSIX and remote paths", () => {
  const rows = ["/work/a\\b", "/work/a/b", "ssh://dev/work/a\\b", "ssh://dev/work/a/b"].map((path) => ({
    path,
    name: "demo",
    openedAtMs: null,
    branch: null,
  }));
  expect(groupProjects(rows, []).recent).toEqual(rows);
});

it("folds drive letters and UNC separators when deduplicating windows", () => {
  const windows = ["D:\\work\\demo", "d:/work/demo", "\\\\server\\share\\demo", "//server/share/demo"].map((root) => ({
    root,
    name: "demo",
    current: false,
    remote: null,
  }));
  expect(groupProjects([], windows).open.map((p) => p.path)).toEqual([windows[0]!.root, windows[2]!.root]);
});
