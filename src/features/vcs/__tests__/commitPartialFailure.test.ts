import { beforeEach, expect, it, vi } from "vitest";

const commit = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    call: (p: Promise<unknown>) => p,
    commands: { ...real.commands, vcsCommit: commit, vcsConfigGet: async () => "configured" },
  };
});

import { setLocale } from "@/platform/i18n";
import { IpcError } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { useTasks } from "@/workbench/tasks";
import { commitChanges } from "../changeOps";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const notify = vi.fn();
const HOOK = "lint: 2 problems";

function open(...names: string[]) {
  const roots = names.map((name) => `/p/${name}`);
  useVcs.setState({
    available: false,
    root: "/p",
    // The selected repository is committed last.
    repo: roots.at(-1)!,
    roots,
    kinds: Object.fromEntries(roots.map((root) => [root, "git" as const])),
    status: roots.map((root) => ({
      path: `${root}/f.txt`,
      relPath: "f.txt",
      staged: null,
      unstaged: "modified",
      renamedFrom: null,
    })),
    branch: null,
    operations: {},
    heads: {},
  });
}

const failIn = (name: string, error: Error) =>
  commit.mockImplementation(async (root: string) => {
    if (root === `/p/${name}`) throw error;
    return "c1";
  });

beforeEach(() => {
  localStorage.clear();
  notify.mockClear();
  commit.mockReset();
  provideNotificationService({ notify } as never);
  useProject.setState({ settings: null, project: null });
  useCommit.setState({ message: "Fix it", amend: false, checks: new Map(), checkResult: null, operation: null });
});

it("names the committed, failed and remaining repositories when a commit stops halfway", async () => {
  open("api", "docs", "web", "app");
  failIn("web", new Error(HOOK));
  expect(await commitChanges()).toBeUndefined();
  expect(commit.mock.calls.map(([root]) => root)).toEqual(["/p/api", "/p/docs", "/p/web"]);
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({
      level: "error",
      title: "Commit partially failed",
      body: `Stopped in web.\nCompleted in api, docs.\nNot started in app.\n\n${HOOK}`,
    }),
  );
});

it("names the failed repository when nothing was committed yet", async () => {
  open("api", "docs");
  failIn("api", new Error(HOOK));
  await commitChanges();
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Commit failed", body: `Stopped in api.\nNot started in docs.\n\n${HOOK}` }),
  );
});

it("keeps the plain error for a single repository", async () => {
  open("api");
  failIn("api", new Error(HOOK));
  await commitChanges();
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Commit failed", body: HOOK }));
});

it("tells what was already committed when the commit is cancelled halfway", async () => {
  open("api", "docs");
  failIn("docs", new IpcError({ kind: "cancelled", message: "cancelled" }));
  await commitChanges();
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({
      level: "info",
      title: "Commit cancelled",
      body: "Stopped in docs.\nCompleted in api.",
    }),
  );
});

it("does not name a repository as stopped when the cancelled commit never reached it", async () => {
  open("api", "docs", "web");
  commit.mockImplementation(async () => {
    const committing = () => useTasks.getState().tasks.find((t) => t.title === "Committing…" && !t.done);
    // The task appears after a short delay.
    await vi.waitFor(() => expect(committing()).toBeDefined(), { timeout: 2000 });
    committing()!.cancel!();
    return "c1";
  });
  await commitChanges();
  expect(commit).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: "Commit cancelled", body: "Completed in api.\nNot started in docs, web." }),
  );
});

it("translates the title of a partly amended commit and the error", async () => {
  await setLocale("zh");
  try {
    open("api", "docs");
    useCommit.setState({ amend: true });
    failIn("docs", new Error("Invalid commit message"));
    await commitChanges();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "修订提交部分失败", body: expect.stringMatching(/\n\n提交消息无效$/) }),
    );
  } finally {
    await setLocale("en");
  }
});

it("still names the repositories after the project's metadata was read again", async () => {
  open("api", "docs");
  useProject.setState({ project: { root: "/p" } as never });
  commit.mockImplementation(async (root: string) => {
    if (root === "/p/api") return "c1";
    useProject.setState({ project: { root: "/p" } as never });
    throw new Error(HOOK);
  });
  await commitChanges();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Commit partially failed" }));
});

it("does not name repositories in a project opened while the commit ran", async () => {
  open("api", "docs");
  commit.mockImplementation(async (root: string) => {
    if (root === "/p/api") return "c1";
    useProject.setState({ project: { root: "/other" } as never });
    throw new Error(HOOK);
  });
  await commitChanges();
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Commit failed", body: HOOK }));
});
