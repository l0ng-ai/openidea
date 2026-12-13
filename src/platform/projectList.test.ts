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
