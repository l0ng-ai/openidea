/** "All conflicts resolved" › Commit… opens the Commit window of the merge's own project. */
import { afterEach, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";

const mocks = vi.hoisted(() => ({ selectRepo: vi.fn(), execute: vi.fn(), notify: vi.fn() }));

vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  selectRepo: mocks.selectRepo,
}));
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: mocks.execute,
}));

import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService } from "@/workbench/contributions";
import { activate } from "../index";
import { applyStatus, useVcs } from "../store";

let dispose = () => {};
afterEach(() => {
  dispose();
  useProject.setState(useProject.getInitialState(), true);
  useVcs.setState(useVcs.getInitialState(), true);
});

it.each([
  ["opens it", "/p", 1],
  ["leaves a project opened meanwhile alone", "/other", 0],
])("%s", async (_, openRoot, opened) => {
  mocks.execute.mockClear();
  provideNotificationService({ notify: mocks.notify, expire: vi.fn() } as never);
  dispose = activate();
  useProject.setState({ project: { root: "/p", name: "p", isGit: false, trusted: true, settings: {} } as never });
  useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"], kinds: { "/p": "git" }, operations: { "/p": "merge" } });
  const file = { path: "/p/a.ts", relPath: "a.ts", staged: null, renamedFrom: null } as unknown as FileStatus;
  applyStatus([{ ...file, unstaged: "conflicted" }], null);
  applyStatus([{ ...file, unstaged: "modified" }], null);
  const notice = mocks.notify.mock.calls.map(([n]) => n).findLast((n) => n.title === "All conflicts resolved");
  const selecting = deferred<void>();
  mocks.selectRepo.mockReturnValue(selecting.promise);
  notice.actions.find((a: { label: string }) => a.label === "Commit…").run();
  useProject.setState({ project: { root: openRoot } as never });
  selecting.resolve();
  await new Promise((done) => setTimeout(done));
  expect(mocks.execute.mock.calls.filter(([id]) => id === "vcs.commit")).toHaveLength(opened);
});

it("concludes only this merge while other repositories have changes", () => {
  mocks.notify.mockClear();
  provideNotificationService({ notify: mocks.notify, expire: vi.fn() } as never);
  dispose = activate();
  useProject.setState({ project: { root: "/p", name: "p", isGit: false, trusted: true, settings: {} } as never });
  const roots = ["/p/api", "/p/docs"];
  useVcs.setState({
    root: "/p",
    repo: "/p/api",
    roots,
    kinds: { "/p/api": "git", "/p/docs": "git" },
    operations: { "/p/api": "merge" },
  });
  const file = (path: string, unstaged: string) =>
    ({ path, relPath: path, staged: null, unstaged, renamedFrom: null }) as unknown as FileStatus;
  const labels = () =>
    mocks.notify.mock.calls
      .map(([n]) => n)
      .findLast((n) => n.title === "All conflicts resolved")
      .actions.map((a: { label: string }) => a.label);

  applyStatus([file("/p/api/a.ts", "conflicted"), file("/p/docs/n.txt", "modified")], null);
  applyStatus([file("/p/api/a.ts", "modified"), file("/p/docs/n.txt", "modified")], null);
  expect(labels()).toContain("Continue Merge");
  expect(labels()).not.toContain("Commit…");

  applyStatus([file("/p/api/a.ts", "conflicted"), file("/p/docs/n.txt", "untracked")], null);
  applyStatus([file("/p/api/a.ts", "modified"), file("/p/docs/n.txt", "untracked")], null);
  expect(labels()).toContain("Commit…");
});
