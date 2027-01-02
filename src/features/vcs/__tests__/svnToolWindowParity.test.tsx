/**
 * Issue #7433: the Subversion tabs of the version control tool window as IntelliJ has them —
 * Working Copies Information (`WorkingCopyInfoPanel`), Update Info (`UpdateInfoTree`), Incoming
 * (`CommittedChangesTreeBrowser`), the Show Working Copies action and the Console's wording; and
 * the findings of the review of #8212 (H… / M… / L… in the test names).
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SvnIncomingRevision, SvnWorkingCopyInfo, VcsKind } from "@/bindings";

const mocks = vi.hoisted(() => ({
  svnWorkingCopyInfo: vi.fn(),
  svnUpdateOptions: vi.fn(),
  svnUpgrade: vi.fn(),
  svnIncomingRevisions: vi.fn(),
  svnRevisionsBetween: vi.fn(),
  fsEntryKind: vi.fn(),
  cancelRequest: vi.fn(),
  notify: vi.fn(),
  expire: vi.fn(),
  openFile: vi.fn(),
  showToolWindow: vi.fn(),
  confirmDialog: vi.fn(),
  openVcsDiff: vi.fn(),
  contextMenu: vi.fn(),
  executeAction: vi.fn(),
  writeClipboardText: vi.fn(),
  svnCleanup: vi.fn(),
  saveAll: vi.fn(),
  refreshNow: vi.fn(),
  startSvnMergeFrom: vi.fn(),
  requestId: 7300,
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => ({ status: "ok", data });
  return {
    ...real,
    nextRequestId: () => mocks.requestId,
    commands: {
      ...real.commands,
      svnWorkingCopyInfo: (...args: unknown[]) => mocks.svnWorkingCopyInfo(...args),
      svnUpdateOptions: async (...args: unknown[]) => ok(await mocks.svnUpdateOptions(...args)),
      svnUpgrade: async (...args: unknown[]) => ok(mocks.svnUpgrade(...args)),
      svnIncomingRevisions: (...args: unknown[]) => mocks.svnIncomingRevisions(...args),
      svnRevisionsBetween: (...args: unknown[]) => mocks.svnRevisionsBetween(...args),
      fsEntryKind: (...args: unknown[]) => mocks.fsEntryKind(...args),
      cancelRequest: async (...args: unknown[]) => mocks.cancelRequest(...args),
    },
  };
});

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify, expire: mocks.expire }),
  editorService: () => ({ openFile: mocks.openFile }),
  toolWindowService: () => ({ show: mocks.showToolWindow }),
}));

vi.mock("@/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui")>()),
  showContextMenu: (...args: unknown[]) => mocks.contextMenu(...args),
}));

vi.mock("@/platform/actions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/actions")>();
  return {
    ...real,
    executeAction: (id: string, arg?: unknown) =>
      id === "svn.showWorkingCopies" ? real.executeAction(id, arg) : mocks.executeAction(id, arg),
  };
});

vi.mock("@/platform/clipboard", () => ({ writeClipboardText: (t: string) => mocks.writeClipboardText(t) }));

vi.mock("../dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs")>()),
  confirmDialog: (...args: unknown[]) => mocks.confirmDialog(...args),
}));

vi.mock("../diffInput", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../diffInput")>()),
  openVcsDiff: (...args: unknown[]) => mocks.openVcsDiff(...args),
}));

vi.mock("../svn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../svn")>()),
  svnCleanup: (...args: unknown[]) => mocks.svnCleanup(...args),
}));

vi.mock("../svnMergeFrom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../svnMergeFrom")>()),
  startSvnMergeFrom: (...args: unknown[]) => mocks.startSvnMergeFrom(...args),
}));

vi.mock("../ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ops")>()),
  saveAll: () => mocks.saveAll(),
}));

vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  refreshNow: () => mocks.refreshNow(),
}));

import { getAction, isActionEnabled } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { useTasks } from "@/workbench/tasks";
import { registerVcsActions } from "../actions";
import { VcsDialogHost } from "../dialogs";
import { GitToolWindow } from "../GitLog";
import { gitTabs } from "../gitTabs";
import { useGitLog } from "../logStore";
import { notifyUpdated } from "../ops";
import { notifySvnProjectUpdated, useSvnPanelRefresh, useVcs } from "../store";
import {
  dateGroup,
  forgetIncoming,
  incomingDiff,
  incomingTree,
  revisionChanges,
  SvnIncomingPanel,
} from "../svnIncoming";
import {
  addSvnUpdate,
  changelistTree,
  shownCount,
  SvnUpdateInfo,
  updatedFileDiff,
  updateGroupsOf,
  updateTree,
  useSvnUpdates,
  type UpdateNode,
} from "../svnUpdateInfo";
import { formatVersion, newerFormats, SvnWorkingCopiesPanel } from "../svnWorkingCopies";
import { installSvnToolWindow } from "../svnDetection";
import { installSvnOnFirstUse } from "../svnOnFirstUse";

const A = "/w/app";
const B = "/w/lib";

beforeEach(() => {
  useVcs.setState({
    available: true,
    root: "/w",
    roots: [A, B],
    kinds: { [A]: "subversion", [B]: "subversion" },
    repo: A,
  });
  mocks.fsEntryKind.mockResolvedValue({ status: "ok", data: "file" });
  mocks.confirmDialog.mockResolvedValue(true);
  mocks.saveAll.mockResolvedValue(undefined);
  mocks.refreshNow.mockResolvedValue(undefined);
  mocks.requestId = 7300;
});

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  useSvnUpdates.setState({ updates: [] });
  useGitLog.setState({ tab: "log" });
  forgetIncoming();
});

const lastMenu = () =>
  (mocks.contextMenu.mock.calls.at(-1)![1] as { label?: string; run?: () => void; disabled?: boolean }[]).filter(
    (i) => i.label,
  );

// ---------------------------------------------------------------------------

describe("the tool window and its tabs", () => {
  it("has Show Working Copies, which shows the Working Copies Information tab", async () => {
    const off = registerVcsActions();
    try {
      await getAction("svn.showWorkingCopies")!.run({ arg: undefined, ctx: {} });
      expect(useGitLog.getState().tab).toBe("svnInfo");
      expect(mocks.showToolWindow).toHaveBeenCalledWith("git", true);
    } finally {
      off();
    }
  });

  it("M7: offers Show Working Copies while a Git root of a mixed project is selected", () => {
    const off = registerVcsActions();
    try {
      const action = getAction("svn.showWorkingCopies")!;
      setContext("vcsAvailable", true);
      setContext("vcsKind", "git");
      setContext("vcsAnySvn", true);
      expect(isActionEnabled(action)).toBe(true);
      setContext("vcsAnySvn", false);
      expect(isActionEnabled(action)).toBe(false);
    } finally {
      off();
    }
  });

  it.each<[Record<string, VcsKind>, string, string]>([
    [{ [A]: "subversion", [B]: "subversion" }, "Subversion commands run by the IDE appear here.", "Subversion console"],
    [
      { [A]: "git", [B]: "subversion" },
      "Version control commands run by the IDE appear here.",
      "Version control console",
    ],
    [{ [A]: "git", [B]: "git" }, "Git commands run by the IDE appear here.", "Git console"],
  ])("names the console after the project's systems (%o)", (kinds, empty, name) => {
    useVcs.setState({ kinds });
    useGitLog.setState({ tab: "console" });
    render(<GitToolWindow />);
    expect(screen.getByText(empty)).toBeInTheDocument();
    expect(screen.getByRole("log", { name })).toBeInTheDocument();
  });

  it("H11: a project without Subversion lists no Update Info tab", () => {
    const updates = [{ id: "svnUpdate:9", time: "9:00" }];
    const ids = (hasSvn: boolean) =>
      gitTabs({
        modal: false,
        combine: false,
        tab: "log",
        logTabs: [],
        shelfCount: 0,
        stashCount: 0,
        hasSvn,
        svnUpdates: updates,
      }).map((t) => t.id);
    expect(ids(true)).toContain("svnUpdate:9");
    expect(ids(false)).not.toContain("svnUpdate:9");
  });

  it("detects the working copies of a project once it has the first one", async () => {
    mocks.svnWorkingCopyInfo.mockReset();
    mocks.svnWorkingCopyInfo.mockResolvedValue({ status: "error", error: { kind: "internal", message: "E155036" } });
    useVcs.setState({ roots: [A], kinds: { [A]: "git" } });
    const off = installSvnOnFirstUse();
    try {
      useVcs.setState({ roots: [A, B] });
      await new Promise((resolve) => setTimeout(resolve));
      expect(mocks.svnWorkingCopyInfo).not.toHaveBeenCalled();
      useVcs.setState({ kinds: { [A]: "git", [B]: "subversion" } });
      await waitFor(() => expect(mocks.svnWorkingCopyInfo).toHaveBeenCalledOnce());
      await waitFor(() => expect(mocks.notify).toHaveBeenCalled());
    } finally {
      off();
    }
    useVcs.setState({ roots: [A], kinds: { [A]: "subversion" } });
    await new Promise((resolve) => setTimeout(resolve));
    expect(mocks.svnWorkingCopyInfo).toHaveBeenCalledOnce();
  });

  it("H11, M7: another project starts without the last one's Update Info tabs, Incoming or balloon", async () => {
    mocks.svnWorkingCopyInfo.mockImplementation(async (_request: number, root: string) =>
      root === B ? { status: "error", error: { kind: "internal", message: "E155036" } } : { status: "ok", data: [] },
    );
    useProject.setState({ project: { root: "/w", name: "w" } as never });
    const off = installSvnToolWindow();
    try {
      act(() => useVcs.setState({ roots: [A, B, "/w/x"], kinds: { [A]: "subversion", [B]: "subversion" } }));
      await waitFor(() =>
        expect(mocks.notify).toHaveBeenCalledWith(
          expect.objectContaining({ title: "Errors found while detecting Subversion working copies." }),
        ),
      );
      addSvnUpdate([{ root: A, files: [{ path: `${A}/a.txt`, action: "U   " }], from: "1", to: "2" }]);
      act(() => useProject.setState({ project: { root: "/other", name: "other" } as never }));
      expect(useSvnUpdates.getState().updates).toEqual([]);
      expect(mocks.expire).toHaveBeenCalledWith("svn.workingCopies.detectionErrors");
    } finally {
      off();
    }
  });
});

// ---------------------------------------------------------------------------

const info = (over: Partial<SvnWorkingCopyInfo>): SvnWorkingCopyInfo => ({
  root: A,
  url: "https://svn.example.com/repos/app/trunk",
  repositoryRoot: "https://svn.example.com/repos/app",
  uuid: "u",
  revision: 12,
  lastChangedRev: 11,
  lastChangedAuthor: "alice",
  lastChangedTimeMs: 0,
  depth: "infinity",
  format: "31",
  isSwitched: false,
  isWcRoot: true,
  isExternal: false,
  error: null,
  formats: ["1.8", "1.15"],
  ...over,
});

describe("Subversion Working Copies Information", () => {
  it("names formats as IntelliJ does and offers Change only for a newer one", () => {
    expect(["4", "10", "29", "31", "32", "1.8", "99", null].map((f) => formatVersion(f))).toEqual([
      "1.3",
      "1.6",
      "1.7",
      "1.8",
      "1.15",
      "1.8",
      null,
      null,
    ]);
    expect(newerFormats(info({ format: "31" }))).toEqual(["1.15"]);
    expect(newerFormats(info({ format: "32" }))).toEqual([]);
    expect(newerFormats(info({ format: "31", formats: ["1.8"] }))).toEqual([]);
  });

  it("lists the copies by path with IntelliJ's rows and links, an error in red without links", async () => {
    mocks.svnWorkingCopyInfo.mockResolvedValue({
      status: "ok",
      data: [
        info({ root: B, error: "E155036: upgrade required", url: "", format: null, depth: "" }),
        info({ url: "https://svn.example.com/repos/app/my%20trunk", depth: "immediates" }),
        info({ root: `${A}/vendor`, isExternal: true, format: "32" }),
        info({ root: `${A}/feature`, isSwitched: true, isWcRoot: false }),
      ],
    });
    useVcs.setState({
      roots: [A, `${A}/vendor`, B],
      kinds: { [A]: "subversion", [`${A}/vendor`]: "subversion", [B]: "subversion" },
    });
    render(<SvnWorkingCopiesPanel />);
    await screen.findByRole("region", { name: A });
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual([
      A,
      `${A}/feature`,
      `${A}/vendor`,
      B,
    ]);
    const app = within(screen.getByRole("region", { name: A }));
    expect(app.getByText("https://svn.example.com/repos/app/my trunk")).toBeInTheDocument();
    expect(app.getByText("1.8")).toBeInTheDocument();
    expect(app.getByRole("button", { name: "Change" })).toBeInTheDocument();
    expect(app.getByText("immediates")).toBeInTheDocument();
    expect(app.getByRole("button", { name: "Fix" })).toBeInTheDocument();
    expect(app.getByText("Working copy root")).toBeInTheDocument();
    expect(
      app
        .getAllByRole("button")
        .map((b) => b.textContent)
        .slice(2),
    ).toEqual([
      "Cleanup",
      "Configure Branches",
      "Merge From…",
      "Show Log",
      "Update Project…",
      "Relocate…",
      "Switch to URL…",
      "Compare with Branch…",
    ]);
    expect(app.getByRole("button", { name: "Merge From…" }).className).toMatch(/boldLink/);
    expect(within(screen.getByRole("region", { name: `${A}/vendor` })).getByText("External")).toBeInTheDocument();
    const broken = within(screen.getByRole("region", { name: B }));
    expect(broken.getByRole("alert")).toHaveTextContent("E155036: upgrade required");
    expect(broken.queryByRole("button", { name: "Cleanup" })).toBeNull();
    // The toolbar has Refresh only, at the left.
    const toolbar = screen.getByRole("toolbar", { name: "Working Copies" });
    expect(toolbar).toHaveAttribute("aria-orientation", "vertical");
    expect(
      within(toolbar)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Refresh"]);
  });

  it("H4: a switched folder keeps Switch and Compare; the working copy's links act on the working copy", async () => {
    mocks.svnWorkingCopyInfo.mockResolvedValue({
      status: "ok",
      data: [info({}), info({ root: `${A}/feature`, isSwitched: true, isWcRoot: false, depth: "files" })],
    });
    render(<SvnWorkingCopiesPanel />);
    const feature = within(await screen.findByRole("region", { name: `${A}/feature` }));
    expect(feature.getByText("Switched")).toBeInTheDocument();
    expect(feature.queryByText("Working copy root")).toBeNull();
    expect(feature.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Switch to URL…",
      "Compare with Branch…",
    ]);
    // H1: a folder of a checkout cannot change the checkout's format.
    expect(feature.queryByRole("button", { name: "Change" })).toBeNull();

    const app = within(screen.getByRole("region", { name: A }));
    fireEvent.click(app.getByRole("button", { name: "Merge From…" }));
    expect(mocks.startSvnMergeFrom).toHaveBeenCalledWith(A);
    // The coverage the earlier Working Copies tests had: Cleanup, Update Project…, Show Log.
    await act(async () => fireEvent.click(app.getByRole("button", { name: "Cleanup" })));
    expect(mocks.svnCleanup).toHaveBeenCalledWith(A);
    fireEvent.click(app.getByRole("button", { name: "Update Project…" }));
    expect(mocks.executeAction).toHaveBeenCalledWith("vcs.update", { repo: A });
    fireEvent.click(app.getByRole("button", { name: "Show Log" }));
    expect(useGitLog.getState().filters.repositories).toEqual([A]);
    expect(useGitLog.getState().tab).toBe("log");
  });

  it("H1: Change is only a working copy root's and offers no older format", async () => {
    mocks.svnWorkingCopyInfo.mockResolvedValue({
      status: "ok",
      data: [info({ isWcRoot: false }), info({ root: B, format: "29", formats: ["1.8", "1.15"] })],
    });
    render(
      <>
        <VcsDialogHost />
        <SvnWorkingCopiesPanel />
      </>,
    );
    const app = within(await screen.findByRole("region", { name: A }));
    expect(app.queryByRole("button", { name: "Change" })).toBeNull();
    fireEvent.click(within(screen.getByRole("region", { name: B })).getByRole("button", { name: "Change" }));
    const dialog = await screen.findByRole("dialog", { name: "Convert Working Copy Format" });
    expect(
      within(dialog)
        .getAllByRole("radio")
        .map((r) => r.closest("label")?.textContent),
    ).toEqual(["1.7 format", "1.8 format", "1.15 format"]);
    expect(
      within(dialog).getByText(
        "A newer format cannot be changed back, and older Subversion clients cannot read the working copy.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByLabelText("1.15 format"));
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "OK" })));
    await waitFor(() => expect(mocks.svnUpgrade).toHaveBeenCalledWith(7300, B, "1.15"));
  });

  it("H2: Depth › Fix saves, runs as a task that can be stopped, offers the conflicts and reads Incoming again", async () => {
    mocks.svnWorkingCopyInfo.mockResolvedValue({ status: "ok", data: [info({ depth: "files" })] });
    let finish!: (value: unknown) => void;
    mocks.svnUpdateOptions.mockReturnValue(new Promise((r) => (finish = r)));
    render(<SvnWorkingCopiesPanel />);
    const fix = await screen.findByRole("button", { name: "Fix" });
    await act(async () => fireEvent.click(fix));
    expect(mocks.confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Set Working Copy Infinity Depth" }),
    );
    await waitFor(() =>
      expect(mocks.svnUpdateOptions).toHaveBeenCalledWith(
        A,
        7300,
        [A],
        { revision: "HEAD", depth: "infinity", setDepth: true, ignoreExternals: false },
        expect.anything(),
      ),
    );
    expect(mocks.saveAll).toHaveBeenCalled();
    await waitFor(() => expect(useTasks.getState().tasks.some((t) => t.id === `svn.setDepth:${A}`)).toBe(true));
    act(() => useTasks.getState().tasks.find((t) => t.id === `svn.setDepth:${A}`)!.cancel!());
    expect(mocks.cancelRequest).toHaveBeenCalledWith(7300);

    const before = useSvnPanelRefresh.getState().incomingVersion;
    await act(async () =>
      finish({ revision: 9, updated: 0, added: 4, deleted: 0, merged: 0, conflicted: 1, output: [] }),
    );
    const balloon = mocks.notify.mock.calls.at(-1)![0] as {
      title: string;
      actions: { label: string; run: () => void }[];
    };
    expect(balloon.title).toBe("Update finished with 1 conflicts");
    balloon.actions[0]!.run();
    expect(mocks.executeAction).toHaveBeenCalledWith("vcs.resolveConflicts", { repositories: [A] });
    expect(useSvnPanelRefresh.getState().incomingVersion).toBe(before + 1);
  });
});

// ---------------------------------------------------------------------------

const labels = (node: UpdateNode): string[] => [node.label, ...(node.children ?? []).flatMap(labels)];

describe("Update Info of a Subversion update", () => {
  it("M3: files svn's letters into IntelliJ's groups, merges before updates, both conflicts of CC", () => {
    expect(
      [
        "U   ",
        " U  ",
        "A   ",
        "D   ",
        "G   ",
        " G  ",
        "GU  ",
        "C   ",
        " C  ",
        "   C",
        "CC  ",
        "AC  ",
        "R   ",
        "E   ",
        "restored",
        "skipped",
      ].map(updateGroupsOf),
    ).toEqual([
      ["updated"],
      ["updated"],
      ["created"],
      ["deleted"],
      ["merged"],
      ["merged"],
      ["merged"],
      ["conflicts"],
      ["propertyConflicts"],
      ["treeConflicts"],
      ["conflicts", "propertyConflicts"],
      ["conflicts"],
      ["notInRepository"],
      [],
      ["restored"],
      ["skipped"],
    ]);
  });

  it("builds IntelliJ's tree: Updated from server first, empty groups left out, a re-added file Replaced", () => {
    const f = (path: string, action: string) => ({ path: `${A}/${path}`, action, root: A });
    const tree = updateTree([
      f("b.txt", "U   "),
      f("A.txt", "U   "),
      f("new.txt", "A   "),
      f("gone.txt", "D   "),
      f("swap.txt", "D   "),
      f("swap.txt", "A   "),
      f("c.txt", "C   "),
      f("m.txt", "G   "),
      f("e.txt", "E   "),
    ]);
    expect(labels(tree)).toEqual([
      // swap.txt, deleted and added again, is one item; e.txt is none.
      "Update Project (7 items)",
      "Updated from server (4 items)",
      "Updated (2 items)",
      `${A}/A.txt`,
      `${A}/b.txt`,
      "Created (1 item)",
      `${A}/new.txt`,
      "Deleted (1 item)",
      `${A}/gone.txt`,
      "Merged with conflicts (1 item)",
      `${A}/c.txt`,
      "Merged (1 item)",
      `${A}/m.txt`,
      "Replaced (1 item)",
      `${A}/swap.txt`,
    ]);
    // Group by Packages: folders under each group.
    expect(labels(updateTree([f("src/a.ts", "U   ")], true))).toEqual([
      "Update Project (1 item)",
      "Updated from server (1 item)",
      "Updated (1 item)",
      `${A}/src`,
      "a.ts",
    ]);
  });

  it("M2: counts what the tab lists: restored and skipped files, a replaced one once, E none", () => {
    expect(
      shownCount([
        { path: "/a", action: "restored" },
        { path: "/b", action: "skipped" },
      ]),
    ).toBe(2);
    expect(shownCount([{ path: "/e", action: "E   " }])).toBe(0);
    expect(
      shownCount([
        { path: "/s", action: "D   " },
        { path: "/s", action: "A   " },
      ]),
    ).toBe(1);
  });

  it("H9: diffs read the repository: a deleted or replaced file's old content, by its repository path", () => {
    const file = { path: `${A}/gone.txt`, action: "D   ", root: A, repoPath: "/trunk/gone.txt" };
    const range = { from: "4", to: "6" };
    expect(updatedFileDiff(file, "deleted", range)).toMatchObject({
      left: { type: "rev", rev: "4", svn: { repo: A, path: "/trunk/gone.txt" } },
      right: { absent: true },
    });
    const replaced = updatedFileDiff({ ...file, action: "A   " }, "replaced", range);
    expect(replaced).toMatchObject({ left: { rev: "4", svn: { path: "/trunk/gone.txt" } }, right: { rev: "6" } });
    expect(updatedFileDiff({ ...file, action: "A   " }, "created", range)).toMatchObject({ left: { absent: true } });
    // An external's file: svn does not print the revision it was at.
    expect(updatedFileDiff(file, "updated", { from: null, to: "3" })).toBeNull();
  });

  it("H12: groups by changelist whichever separators svn printed", () => {
    const files = [{ path: "C:\\wc\\src\\Main.java", action: "U   ", root: "C:\\wc" }];
    const revision: SvnIncomingRevision = {
      root: "C:\\wc",
      revision: 6,
      author: "bob",
      timeMs: 0,
      message: "Tune",
      paths: [{ action: "M", path: "/trunk/src/Main.java", local: "C:\\wc/src/Main.java", kind: "file" }],
    };
    expect(labels(changelistTree(files, [revision]))).toEqual([
      "Update Project (1 item)",
      "#6 Tune",
      "C:\\wc\\src\\Main.java",
    ]);
  });

  it("opens from the balloon's View, with IntelliJ's toolbar, menu, double-click and diff", async () => {
    useProject.setState({ project: { root: "/w", name: "w" } as never });
    await notifyUpdated([], "vcs.remote", 3, [
      {
        root: A,
        files: [
          { path: `${A}/a.txt`, action: "U   ", repoPath: "/trunk/a.txt" },
          { path: `${A}/new.txt`, action: "A   ", repoPath: "/trunk/new.txt" },
          { path: `${A}/gone.txt`, action: "D   ", repoPath: "/trunk/gone.txt" },
        ],
        from: "4",
        to: "6",
      },
    ]);
    const balloon = mocks.notify.mock.calls.at(-1)![0] as {
      title: string;
      actions: { label: string; run: () => void }[];
    };
    expect(balloon.title).toBe("3 Files Updated");
    // M1: IntelliJ's View (a verb), which the catalog keeps apart from the View menu.
    expect(balloon.actions.map((a) => a.label)).toEqual(["View"]);
    const [update] = useSvnUpdates.getState().updates;
    expect(useGitLog.getState().tab).toBe("log");
    act(() => balloon.actions[0]!.run());
    await waitFor(() => expect(useGitLog.getState().tab).toBe(update!.id));

    render(<SvnUpdateInfo id={update!.id} />);
    const toolbar = screen.getByRole("toolbar", { name: "Update Info" });
    expect(
      within(toolbar)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual([
      "Group by Packages",
      "Group by Changelist",
      "Scope Filter",
      "Expand All",
      "Collapse All",
      "Show Diff",
      "Close",
    ]);
    fireEvent.click(within(toolbar).getByRole("button", { name: "Expand All" }));
    fireEvent.doubleClick(await screen.findByText(`${A}/a.txt`));
    await waitFor(() => expect(mocks.openFile).toHaveBeenCalledWith(`${A}/a.txt`, { focus: true }));
    mocks.fsEntryKind.mockResolvedValueOnce({ status: "error", error: { kind: "notFound", message: "gone" } });
    fireEvent.doubleClick(screen.getByText(`${A}/new.txt`));
    await waitFor(() =>
      expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: `${A}/new.txt no longer exists` })),
    );

    // H3: the row right-clicked is the menu's, whatever was selected before.
    fireEvent.mouseDown(screen.getByText(`${A}/a.txt`), { button: 0 });
    fireEvent.contextMenu(screen.getByText(`${A}/gone.txt`));
    expect(lastMenu().map((i) => i.label)).toEqual(["Jump to Source", "Delete", "Show Diff"]);
    expect(lastMenu()[1]!.disabled).toBe(true);
    act(() => lastMenu()[2]!.run!());
    expect(mocks.openVcsDiff.mock.calls.at(-1)![0]).toMatchObject({
      path: `${A}/gone.txt`,
      left: { type: "rev", rev: "4", label: "Before update", svn: { repo: A, path: "/trunk/gone.txt" } },
      right: { absent: true, label: "After update" },
    });
    fireEvent.contextMenu(screen.getByText(`${A}/a.txt`));
    act(() => lastMenu()[1]!.run!());
    // Delete works from this tab (Project View's own Delete… needs the Project View focused).
    expect(mocks.executeAction).toHaveBeenCalledWith("project.deletePaths", [`${A}/a.txt`]);

    // Ctrl/⌘D shows the diff of the selected row.
    mocks.openVcsDiff.mockClear();
    fireEvent.keyDown(screen.getByRole("tree", { name: "Update Info" }), { key: "d", ctrlKey: true });
    expect(mocks.openVcsDiff.mock.calls.at(-1)![0]).toMatchObject({ path: `${A}/a.txt` });
  });

  it("L1: a folder's Jump to Source warns of nothing", async () => {
    const id = addSvnUpdate([{ root: A, files: [{ path: `${A}/src`, action: " U  " }], from: "4", to: "6" }])!;
    mocks.fsEntryKind.mockResolvedValue({ status: "ok", data: "dir" });
    render(<SvnUpdateInfo id={id} />);
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    fireEvent.doubleClick(await screen.findByText(`${A}/src`));
    await waitFor(() => expect(mocks.fsEntryKind).toHaveBeenCalled());
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.openFile).not.toHaveBeenCalled();
  });

  it("groups by changelist after reading the update's revisions", async () => {
    let resolve!: (value: unknown) => void;
    mocks.svnRevisionsBetween.mockReturnValue(new Promise((r) => (resolve = r)));
    const id = addSvnUpdate([{ root: A, files: [{ path: `${A}/a.txt`, action: "U   " }], from: "4", to: "6" }])!;
    render(<SvnUpdateInfo id={id} />);
    fireEvent.click(screen.getByRole("button", { name: "Group by Changelist" }));
    expect(screen.getByText("Loading changelists…")).toBeInTheDocument();
    expect(mocks.svnRevisionsBetween).toHaveBeenCalledWith(7300, A, 5, 6);
    await act(async () =>
      resolve({
        status: "ok",
        data: [
          {
            root: A,
            revision: 6,
            author: "bob",
            timeMs: 0,
            message: "Tune a\nmore",
            paths: [{ action: "M", path: "/trunk/a.txt", local: `${A}/a.txt`, kind: "file" }],
          },
        ],
      }),
    );
    expect(await screen.findByText("#6 Tune a")).toBeInTheDocument();
    expect(screen.queryByText("Loading changelists…")).toBeNull();
  });

  it("H11: each Update Info tab reads its own update's changelists", async () => {
    mocks.svnRevisionsBetween.mockResolvedValue({ status: "ok", data: [] });
    const first = addSvnUpdate([{ root: A, files: [{ path: `${A}/a.txt`, action: "U   " }], from: "4", to: "6" }])!;
    const second = addSvnUpdate([{ root: B, files: [{ path: `${B}/b.txt`, action: "U   " }], from: "7", to: "9" }])!;
    useGitLog.setState({ tab: first });
    render(<GitToolWindow />);
    fireEvent.click(screen.getByRole("button", { name: "Group by Changelist" }));
    await waitFor(() => expect(mocks.svnRevisionsBetween).toHaveBeenCalledWith(7300, A, 5, 6));
    act(() => useGitLog.setState({ tab: second }));
    fireEvent.click(screen.getByRole("button", { name: "Group by Changelist" }));
    await waitFor(() => expect(mocks.svnRevisionsBetween).toHaveBeenCalledWith(7300, B, 8, 9));
  });

  it("H5: stops reading the changelists when the tab closes", async () => {
    mocks.svnRevisionsBetween.mockReturnValue(new Promise(() => {}));
    const id = addSvnUpdate([{ root: A, files: [{ path: `${A}/a.txt`, action: "U   " }], from: "4", to: "6" }])!;
    const { unmount } = render(<SvnUpdateInfo id={id} />);
    fireEvent.click(screen.getByRole("button", { name: "Group by Changelist" }));
    unmount();
    expect(mocks.cancelRequest).toHaveBeenCalledWith(7300);
  });
});

// ---------------------------------------------------------------------------

const DAY = 24 * 3600 * 1000;
// Wednesday, 2026-12-09 10:00 local time.
const NOW = new Date(2026, 11, 9, 10, 0).getTime();

const revision = (
  root: string,
  n: number,
  timeMs: number,
  author = "alice",
  message = `change ${n}`,
): SvnIncomingRevision => ({
  root,
  revision: n,
  author,
  timeMs,
  message,
  paths: [{ action: n % 2 ? "M" : "A", path: `/trunk/f${n}.txt`, local: `${root}/f${n}.txt`, kind: "file" }],
});

const ok = (revisions: SvnIncomingRevision[], errors: { root: string; message: string }[] = []) => ({
  status: "ok",
  data: { revisions, errors },
});

describe("Incoming", () => {
  it("groups revisions by date as IntelliJ does, in the UI's language", () => {
    expect(
      [
        NOW,
        NOW - DAY, // Tuesday
        NOW - 3 * DAY, // Sunday, this week
        NOW - 4 * DAY, // Saturday: last week
        NOW - 10 * DAY, // Sunday of last week
        NOW - 20 * DAY,
        new Date(2025, 11, 20).getTime(),
      ].map((t) => dateGroup(t, NOW, "en")),
    ).toEqual(["Today", "Tuesday", "Sunday", "Last Week", "Last Week", "November", "December 2025"]);
    expect(dateGroup(NOW - DAY, NOW, "zh")).toBe("星期二");
    const byUser = incomingTree([revision(A, 3, NOW), revision(B, 2, NOW - DAY, "bob")], "user", NOW);
    expect(byUser.map((g) => [g.label, g.children!.map((c) => c.label)])).toEqual([
      ["alice", ["#3"]],
      ["bob", ["#2"]],
    ]);
  });

  it("H9: a file's diff reads both revisions from the repository, outside the working copy too", () => {
    const r = revision(A, 7, NOW);
    const added = { action: "A", path: "/trunk/new.txt", local: `${A}/new.txt`, kind: "file" };
    expect(incomingDiff(r, added)).toMatchObject({
      left: { absent: true },
      right: { type: "rev", rev: "7", svn: { repo: A, path: "/trunk/new.txt" } },
    });
    const outside = { action: "M", path: "/branches/x.txt", local: null, kind: "file" };
    expect(incomingDiff(r, outside)).toMatchObject({
      path: "/branches/x.txt",
      left: { rev: "6", svn: { path: "/branches/x.txt" } },
    });
    expect(incomingDiff({ ...r, revision: 1 }, { ...outside, action: "M" }).left).toMatchObject({ absent: true });
  });

  it("shows every working copy's revisions in one tree with IntelliJ's toolbar, menu and diffs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    mocks.svnIncomingRevisions.mockResolvedValue(
      ok(
        [revision(A, 7, NOW, "alice", "Fix\nthe build"), revision(B, 4, NOW, "bob")],
        [{ root: "/w/broken", message: "E170013: unable to connect" }],
      ),
    );
    render(<SvnIncomingPanel />);
    expect(await screen.findByText("Fix // the build")).toBeInTheDocument();
    expect(screen.getByText("change 4")).toBeInTheDocument();
    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("broken: E170013: unable to connect");
    const toolbar = screen.getByRole("toolbar", { name: "Incoming" });
    expect(
      within(toolbar)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual([
      "Refresh",
      "Show Details",
      "Update Project",
      "Filter by",
      "Group by",
      "Expand All",
      "Collapse All",
      "Copy Revision Number",
    ]);

    fireEvent.mouseDown(screen.getByText("Fix // the build"), { button: 0 });
    const changes = screen.getByRole("listbox", { name: "Changed files" });
    expect(within(changes).getByText("/trunk/f7.txt")).toBeInTheDocument();
    fireEvent.doubleClick(within(changes).getByText("/trunk/f7.txt"));
    expect(mocks.openVcsDiff.mock.calls.at(-1)![0]).toMatchObject({
      path: `${A}/f7.txt`,
      left: { type: "rev", rev: "6" },
      right: { type: "rev", rev: "7" },
    });
    // H13: the first file is the current one; Enter and Ctrl/⌘D show its diff from the keyboard.
    mocks.openVcsDiff.mockClear();
    fireEvent.keyDown(changes, { key: "Enter" });
    expect(mocks.openVcsDiff).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(changes, { key: "d", ctrlKey: true });
    expect(mocks.openVcsDiff).toHaveBeenCalledTimes(2);

    fireEvent.click(within(toolbar).getByRole("button", { name: "Copy Revision Number" }));
    expect(mocks.writeClipboardText).toHaveBeenCalledWith("7");
    // H3: the revision right-clicked is the one the menu copies.
    fireEvent.contextMenu(screen.getByText("change 4"));
    expect(lastMenu().map((i) => i.label)).toEqual([
      "Refresh",
      "Show Details",
      "Update Project",
      "Copy Revision Number",
    ]);
    act(() => lastMenu()[3]!.run!());
    expect(mocks.writeClipboardText).toHaveBeenLastCalledWith("4");
    act(() => lastMenu()[2]!.run!());
    expect(mocks.executeAction).toHaveBeenCalledWith("vcs.update", undefined);
  });

  it("H6, H5: reads without a login prompt on its own, may ask on Refresh, and stops when closed", async () => {
    mocks.svnIncomingRevisions.mockResolvedValue(ok([]));
    const { unmount } = render(<SvnIncomingPanel />);
    expect(await screen.findByText("There are no incoming changes")).toBeInTheDocument();
    expect(mocks.svnIncomingRevisions).toHaveBeenLastCalledWith(7300, true);
    // Coverage the earlier Incoming test had: an update reads Incoming again.
    await act(async () => notifySvnProjectUpdated());
    expect(mocks.svnIncomingRevisions).toHaveBeenCalledTimes(2);
    expect(mocks.svnIncomingRevisions).toHaveBeenLastCalledWith(7300, true);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(mocks.svnIncomingRevisions).toHaveBeenLastCalledWith(7300, false));
    // Refresh is disabled until that read has been shown.
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());

    mocks.requestId = 7400;
    mocks.svnIncomingRevisions.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    unmount();
    expect(mocks.cancelRequest).toHaveBeenCalledWith(7400);
  });

  it("M8: back on the tab, keeps its revisions and grouping without reading the server again", async () => {
    mocks.svnIncomingRevisions.mockResolvedValue(ok([revision(A, 7, NOW, "alice"), revision(B, 4, NOW, "bob")]));
    const first = render(<SvnIncomingPanel />);
    await screen.findByText("change 7");
    fireEvent.click(screen.getByRole("button", { name: "Group by" }));
    fireEvent.click(await screen.findByRole("option", { name: "User" }));
    expect((await screen.findAllByText("bob")).length).toBeGreaterThan(1);
    first.unmount();
    render(<SvnIncomingPanel />);
    expect(screen.getByText("change 7")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Group by" })).toHaveTextContent("User");
    expect(mocks.svnIncomingRevisions).toHaveBeenCalledTimes(1);
  });

  it("H13, M8: Filter by User from the keyboard; a user with nothing left no longer filters", async () => {
    mocks.svnIncomingRevisions.mockResolvedValue(ok([revision(A, 7, NOW, "alice"), revision(B, 4, NOW, "bob")]));
    render(<SvnIncomingPanel />);
    await screen.findByText("change 7");
    fireEvent.click(screen.getByRole("button", { name: "Filter by" }));
    fireEvent.click(await screen.findByRole("option", { name: "User" }));
    const users = await screen.findByRole("listbox", { name: "User" });
    users.focus();
    fireEvent.keyDown(users, { key: "ArrowDown" });
    expect(screen.queryByText("change 7")).toBeNull();
    expect(screen.getByText("change 4")).toBeInTheDocument();
    // bob's revisions are gone: the list no longer filters by him.
    mocks.svnIncomingRevisions.mockResolvedValue(ok([revision(A, 7, NOW, "alice")]));
    await act(async () => notifySvnProjectUpdated());
    expect(await screen.findByText("change 7")).toBeInTheDocument();
  });

  it("M10: follows the UI's language", async () => {
    // Wednesday noon of last week: "now minus 8 days" falls two weeks back on a Sunday.
    const today = new Date();
    const lastWeek = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay() - 4, 12);
    mocks.svnIncomingRevisions.mockResolvedValue(ok([revision(A, 7, lastWeek.getTime())]));
    render(<SvnIncomingPanel />);
    await screen.findByText("change 7");
    expect(screen.getByText("Last Week")).toBeInTheDocument();
    await act(async () => void (await setLocale("zh")));
    try {
      expect(await screen.findByText("上周")).toBeInTheDocument();
    } finally {
      await act(async () => void (await setLocale("en")));
    }
  });
});

// ---------------------------------------------------------------------------
// #8220: the follow-ups of #8212

describe("#8220", () => {
  it("1: Group by Changelist lists the files no revision has, and the packages toggle waits", async () => {
    const files = [
      { path: `${A}/a.txt`, action: "U   ", root: A },
      { path: `${A}/kept.txt`, action: "restored", root: A },
    ];
    const tree = changelistTree(files, [
      {
        root: A,
        revision: 6,
        author: "bob",
        timeMs: 0,
        message: "Tune",
        paths: [
          {
            action: "M",
            path: "/trunk/a.txt",
            local: `${A}/a.txt`,
            kind: "file",
            copyFrom: null,
            copyFromRevision: null,
          },
        ],
      },
    ]);
    expect(labels(tree)).toEqual([
      "Update Project (2 items)",
      "#6 Tune",
      `${A}/a.txt`,
      "Other files (1 item)",
      `${A}/kept.txt`,
    ]);

    mocks.svnRevisionsBetween.mockResolvedValue({ status: "ok", data: [] });
    const id = addSvnUpdate([{ root: A, files, from: "4", to: "6" }])!;
    render(<SvnUpdateInfo id={id} />);
    expect(screen.getByRole("button", { name: "Group by Packages" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Group by Changelist" }));
    // IntelliJ's UpdateInfoTree: the changelists are their own grouping.
    expect(screen.getByRole("button", { name: "Group by Packages" })).toBeDisabled();
    expect(await screen.findByText("Other files (2 items)")).toBeInTheDocument();
  });

  it("2: the balloon of an update of Git and Subversion together opens the Update Info too", async () => {
    useProject.setState({ project: { root: "/w", name: "w" } as never });
    await notifyUpdated([{ repo: "/w/git", from: "aaa", to: "bbb" }], "vcs.remote", 1, [
      { root: A, files: [{ path: `${A}/a.txt`, action: "U   " }], from: "4", to: "6" },
    ]);
    const balloon = mocks.notify.mock.calls.at(-1)![0] as { actions: { label: string; run: () => void }[] };
    expect(balloon.actions.map((a) => a.label)).toEqual(["View Commits", "View"]);
    const [update] = useSvnUpdates.getState().updates;
    act(() => balloon.actions[1]!.run());
    await waitFor(() => expect(useGitLog.getState().tab).toBe(update!.id));
    expect(mocks.showToolWindow).toHaveBeenCalledWith("git", true);
  });

  it("3: a moved file is compared with its old path, the deletion of which is no row of its own", () => {
    const path = (action: string, p: string, copyFrom: string | null = null) => ({
      action,
      path: p,
      local: null,
      kind: "file",
      copyFrom,
      copyFromRevision: copyFrom ? 2 : null,
    });
    const r: SvnIncomingRevision = {
      ...revision(A, 3, NOW),
      paths: [
        path("D", "/trunk/a.txt"),
        path("A", "/trunk/b.txt", "/trunk/a.txt"),
        path("A", "/trunk/c.txt", "/trunk/keep.txt"),
        path("A", "/trunk/copy", "/trunk/dir"),
        path("M", "/trunk/copy/x.txt"),
      ],
    };
    expect(revisionChanges(r).map((c) => [c.path.path, c.before])).toEqual([
      ["/trunk/b.txt", "/trunk/a.txt"],
      ["/trunk/c.txt", null],
      ["/trunk/copy", null],
      ["/trunk/copy/x.txt", "/trunk/dir/x.txt"],
    ]);
    const [moved] = revisionChanges(r);
    expect(incomingDiff(r, moved!.path, moved!.before)).toMatchObject({
      left: { type: "rev", rev: "2", svn: { repo: A, path: "/trunk/a.txt" } },
      right: { type: "rev", rev: "3", svn: { repo: A, path: "/trunk/b.txt" } },
    });
  });

  it("5: leaving Working Copies Information stops the scan for switched folders", async () => {
    mocks.svnWorkingCopyInfo.mockReturnValue(new Promise(() => {}));
    const { unmount } = render(<SvnWorkingCopiesPanel />);
    expect(mocks.svnWorkingCopyInfo).toHaveBeenCalledWith(7300, null);
    unmount();
    expect(mocks.cancelRequest).toHaveBeenCalledWith(7300);
  });

  it("6: Before update is the file's own revision when it was not the working copy's", () => {
    const file = { path: `${A}/a.txt`, action: "U   ", root: A, repoPath: "/trunk/a.txt", fromRevision: "2" };
    expect(updatedFileDiff(file, "updated", { from: "1", to: "3" })).toMatchObject({
      left: { rev: "2", label: "Before update" },
      right: { rev: "3", label: "After update" },
    });
  });
});
