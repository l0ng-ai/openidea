import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchInfo, FileStatus, ProjectInfo, Settings, VcsRoot } from "@/bindings";
import { commands, emitLocalIdeEvent, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService } from "@/workbench/contributions";
import { installFileConfirmations } from "../confirmations";
import { installVcsStore, refreshNow, useVcs } from "../store";

vi.mock(import("@/platform/ipc"), async (original) => ({
  ...(await original()),
  isTauri: vi.fn(() => false),
}));

type Ok<T> = { status: "ok"; data: T };
const ok = <T>(data: T): Ok<T> => ({ status: "ok", data });
const file = (path: string): FileStatus => ({
  path,
  relPath: path.slice(3),
  staged: null,
  unstaged: "untracked",
  renamedFrom: null,
});
const root = "/p";
const project: ProjectInfo = {
  root,
  name: "p",
  displayName: "p",
  isGit: true,
  trusted: true,
  settings: {} as Settings,
};
const vcsRoot: VcsRoot = {
  root,
  branchRoot: root,
  kind: "git",
  head: "main",
  headCommit: "abc1234",
  operation: null,
  shallow: false,
};
const branch: BranchInfo = {
  head: "main",
  headCommit: "abc1234",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
const settings = (external: boolean): Settings =>
  ({
    vcs: {
      confirmation: {
        onCreate: "silently",
        applyToExternalFiles: external,
      },
    },
  }) as Settings;
const flush = async () => {
  for (let i = 0; i < 30; i++) {
    // oxlint-disable-next-line no-await-in-loop -- each await flushes one microtask turn; the number of turns is the point
    await Promise.resolve();
  }
};

const asset = "/p/Assets/New.cs";
const notify = vi.fn();
let disposeStore: () => void;
let disposeConfirmations: () => void;
let files: FileStatus[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  files = [file(asset)];
  vi.mocked(isTauri).mockReturnValue(false);
  vi.spyOn(commands, "vcsRoots").mockResolvedValue(ok([vcsRoot]));
  vi.spyOn(commands, "vcsBranchInfo").mockResolvedValue(ok(branch));
  vi.spyOn(commands, "vcsStatus").mockImplementation(async () => ok(files));
  vi.spyOn(commands, "vcsStatusPaths").mockImplementation(async (paths) =>
    ok(files.filter((entry) => paths.includes(entry.path))),
  );
  vi.spyOn(commands, "vcsStage").mockImplementation(async (paths) => {
    files = files.map((entry) => (paths.includes(entry.path) ? { ...entry, staged: "added", unstaged: null } : entry));
    return ok(null);
  });
  provideNotificationService({ notify });
  useProject.setState({ project, settings: settings(false), opening: false, openingPath: null, lightEdit: false });
  disposeStore = installVcsStore();
  disposeConfirmations = installFileConfirmations();
});

afterEach(() => {
  disposeConfirmations();
  disposeStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useProject.setState(useProject.getInitialState(), true);
  useVcs.setState(useVcs.getInitialState(), true);
});

describe("external file additions through the VCS store", () => {
  it("does not stage an old file revealed by an ignore-rule refresh", async () => {
    const hidden = "/p/build/Existing.bin";
    const added = "/p/External.cs";
    useProject.setState({ settings: settings(true) });
    files = [file(asset)];
    await refreshNow();
    await flush();
    expect(commands.vcsStage).not.toHaveBeenCalled();

    files = [file(asset), file(hidden)];
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: [],
      ignoreRules: ["/p/.gitignore"],
    });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(useVcs.getState().status.map((entry) => entry.path)).toContain(hidden);
    expect(commands.vcsStage).not.toHaveBeenCalled();

    files = [file(asset), file(hidden), file(added)];
    emitLocalIdeEvent({ type: "fsChanged", created: [added], modified: [], removed: [], ignoreRules: [] });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(commands.vcsStage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("uses a fresh baseline when the option is enabled during a pending watcher refresh", async () => {
    const late = "/p/Late.cs";
    const added = "/p/External.cs";
    await refreshNow();
    await flush();
    expect(commands.vcsStage).not.toHaveBeenCalled();

    // The file exists and the watcher has queued its status read, but no status has arrived yet.
    files = [file(asset), file(late)];
    emitLocalIdeEvent({ type: "fsChanged", created: [late], modified: [], removed: [], ignoreRules: [] });
    const fresh = deferred<Ok<FileStatus[]>>();
    vi.mocked(commands.vcsStatus).mockReturnValueOnce(fresh.promise);

    const reads = vi.mocked(commands.vcsStatus).mock.calls.length;
    useProject.setState({ settings: settings(true) });
    expect(commands.vcsStatus).toHaveBeenCalledTimes(reads + 1);
    await flush();
    expect(commands.vcsStage).not.toHaveBeenCalled();
    fresh.resolve(ok([file(asset), file(late)]));
    await flush();
    expect(commands.vcsStage).not.toHaveBeenCalled();

    files = [file(asset), file(late), file(added)];
    emitLocalIdeEvent({ type: "fsChanged", created: [added], modified: [], removed: [], ignoreRules: [] });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(commands.vcsStage).toHaveBeenCalledExactlyOnceWith([added]);
  });
});
