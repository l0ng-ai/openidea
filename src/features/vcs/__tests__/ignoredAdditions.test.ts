import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus, ProjectInfo } from "@/bindings";
import { _emitEditorEvent } from "@/editor/api";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { installIgnoredAdditions } from "../ignoredAdditions";
import { useVcs } from "../store";

const mocks = vi.hoisted(() => ({
  matches: vi.fn(),
  unstage: vi.fn(),
  notify: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsIgnoredAdditions: mocks.matches,
      vcsUnstageIgnoredAdditions: mocks.unstage,
    },
  };
});
vi.mock("../store", async (original) => ({
  ...(await original<typeof import("../store")>()),
  refreshNow: mocks.refresh,
}));

const ignore = "/p/.gitignore";
const added = (relPath: string): FileStatus => ({
  path: `/p/${relPath}`,
  relPath,
  staged: "added",
  unstaged: null,
  renamedFrom: null,
});
const local = added(".openidea/.gitignore");
const source = added("main.ts");
const save = async (path = ignore) => {
  _emitEditorEvent({ type: "docSaved", doc: 1, path });
  await vi.runAllTimersAsync();
};
/** The offer's body, and its Unstage action run as the user would. */
const offer = (n = 0) => mocks.notify.mock.calls[n]![0] as { body: string; actions: { run(): void }[] };
const unstage = async (n = 0) => {
  offer(n).actions[0]!.run();
  await vi.runAllTimersAsync();
};
let dispose: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.matches.mockResolvedValue({ status: "ok", data: [local.path] });
  mocks.unstage.mockResolvedValue({ status: "ok", data: null });
  mocks.refresh.mockResolvedValue(undefined);
  provideNotificationService({ notify: mocks.notify });
  useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo, opening: false });
  useVcs.setState({
    available: true,
    root: "/p",
    roots: ["/p"],
    repo: "/p",
    kinds: { "/p": "git" },
    operations: {},
    statusLoaded: true,
    status: [local, source],
  });
  dispose = installIgnoredAdditions();
});

afterEach(() => {
  dispose();
  vi.useRealTimers();
});

describe("staged additions after saving .gitignore", () => {
  it("offers only matching additions and refreshes after unstaging them", async () => {
    await save();
    expect(mocks.matches).toHaveBeenCalledExactlyOnceWith(ignore);
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(offer().body).toContain(local.relPath);
    expect(offer().body).not.toContain(source.relPath);
    expect(mocks.unstage).not.toHaveBeenCalled();
    await unstage();
    expect(mocks.unstage).toHaveBeenCalledExactlyOnceWith(ignore, [local.path]);
    expect(mocks.refresh).toHaveBeenCalledAfter(mocks.unstage);
  });

  it("keeps offered additions staged without offering them again until the matches change", async () => {
    await save();
    await save();
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.unstage).not.toHaveBeenCalled();
    mocks.matches.mockResolvedValue({ status: "ok", data: [local.path, source.path] });
    await save();
    expect(mocks.notify).toHaveBeenCalledTimes(2);
    expect(offer(1).body).not.toContain(local.relPath);
    await unstage(1);
    expect(mocks.unstage).toHaveBeenCalledExactlyOnceWith(ignore, [source.path]);
  });

  it.each(["project switch", "disposal"])("ignores Unstage after %s", async (reason) => {
    await save();
    if (reason === "project switch") {
      useProject.setState({ project: { root: "/other", trusted: true } as ProjectInfo });
    } else dispose();
    await unstage();
    expect(mocks.unstage).not.toHaveBeenCalled();
  });

  it("stays quiet when Git finds no matching rules", async () => {
    mocks.matches.mockResolvedValue({ status: "ok", data: [] });
    await save();
    expect(mocks.matches).toHaveBeenCalledExactlyOnceWith(ignore);
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.unstage).not.toHaveBeenCalled();
  });

  it("skips ordinary saves and non-Git roots", async () => {
    await save(source.path);
    useVcs.setState({ kinds: { "/p": "subversion" } });
    await save();
    expect(mocks.matches).not.toHaveBeenCalled();
  });

  it("limits a nested .gitignore to its own directory tree and repository", async () => {
    const nested = "/p/pkg/.gitignore";
    const child = added("pkg/build/output.js");
    useVcs.setState({ roots: ["/p", "/p/pkg/nested"] });
    mocks.matches.mockResolvedValue({
      status: "ok",
      data: ["/p/pkg-other/output.js", child.path, "/p/pkg/nested/output.js"],
    });
    await save(nested);
    await unstage();
    expect(mocks.unstage).toHaveBeenCalledExactlyOnceWith(nested, [child.path]);
  });

  it("skips ongoing Git operations and untrusted projects", async () => {
    useVcs.setState({ operations: { "/p": "merge" } });
    await save();
    useVcs.setState({ operations: {} });
    useProject.setState({ project: { root: "/p", trusted: false } as ProjectInfo });
    await save();
    expect(mocks.matches).not.toHaveBeenCalled();
  });

  it("finds additions staged just before saving even when the cached status is stale", async () => {
    useVcs.setState({ status: [{ ...local, staged: null, unstaged: "untracked" }] });
    await save();
    await unstage();
    expect(mocks.unstage).toHaveBeenCalledExactlyOnceWith(ignore, [local.path]);
  });
});
