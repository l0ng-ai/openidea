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
  ask: vi.fn(),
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
vi.mock("@/workbench/messages", () => ({ ask: mocks.ask }));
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
let dispose: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.matches.mockResolvedValue({ status: "ok", data: [local.path] });
  mocks.unstage.mockResolvedValue({ status: "ok", data: null });
  mocks.ask.mockResolvedValue({ button: "unstage", checked: false });
  mocks.refresh.mockResolvedValue(undefined);
  provideNotificationService({ notify: vi.fn() });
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
  it("shows only matching additions and refreshes after unstaging the confirmed paths", async () => {
    await save();
    expect(mocks.matches).toHaveBeenCalledExactlyOnceWith(ignore);
    expect(mocks.ask).toHaveBeenCalledOnce();
    const { body } = mocks.ask.mock.calls[0]![0];
    expect(body).toContain(local.relPath);
    expect(body).not.toContain(source.relPath);
    expect(mocks.unstage).toHaveBeenCalledExactlyOnceWith(ignore, [local.path]);
    expect(mocks.refresh).toHaveBeenCalledAfter(mocks.unstage);
  });

  it("keeps declined additions staged without asking again until the matches change", async () => {
    mocks.ask.mockResolvedValueOnce({ button: "cancel", checked: false });
    await save();
    await save();
    expect(mocks.ask).toHaveBeenCalledOnce();
    expect(mocks.unstage).not.toHaveBeenCalled();
    mocks.matches.mockResolvedValue({ status: "ok", data: [local.path, source.path] });
    await save();
    expect(mocks.ask).toHaveBeenCalledTimes(2);
    expect(mocks.ask.mock.calls[1]![0].body).not.toContain(local.relPath);
    expect(mocks.unstage).toHaveBeenCalledExactlyOnceWith(ignore, [source.path]);
  });

  it.each(["project switch", "disposal"])("ignores a confirmation after %s", async (reason) => {
    mocks.ask.mockImplementationOnce(async () => {
      if (reason === "project switch") {
        useProject.setState({ project: { root: "/other", trusted: true } as ProjectInfo });
      } else dispose();
      return { button: "unstage", checked: false };
    });
    await save();
    expect(mocks.ask).toHaveBeenCalledOnce();
    expect(mocks.unstage).not.toHaveBeenCalled();
  });

  it("stays quiet when Git finds no matching rules", async () => {
    mocks.matches.mockResolvedValue({ status: "ok", data: [] });
    await save();
    expect(mocks.matches).toHaveBeenCalledExactlyOnceWith(ignore);
    expect(mocks.ask).not.toHaveBeenCalled();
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
    expect(mocks.unstage).toHaveBeenCalledExactlyOnceWith(ignore, [local.path]);
  });
});
