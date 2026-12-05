/**
 * Issue #7433: the Subversion tabs of the version control tool window as IntelliJ has them —
 * Working Copies Information (`WorkingCopyInfoPanel`), Update Info (`UpdateInfoTree`), Incoming
 * (`CommittedChangesTreeBrowser`), the Show Working Copies action and the Console's wording.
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
  fsProbe: vi.fn(),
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
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => ({ status: "ok", data });
  return {
    ...real,
    nextRequestId: () => 7300,
    commands: {
      ...real.commands,
      svnWorkingCopyInfo: (...args: unknown[]) => mocks.svnWorkingCopyInfo(...args),
      svnUpdateOptions: async (...args: unknown[]) => ok(mocks.svnUpdateOptions(...args)),
      svnUpgrade: async (...args: unknown[]) => ok(mocks.svnUpgrade(...args)),
      svnIncomingRevisions: (...args: unknown[]) => mocks.svnIncomingRevisions(...args),
      svnRevisionsBetween: (...args: unknown[]) => mocks.svnRevisionsBetween(...args),
      fsProbe: (...args: unknown[]) => mocks.fsProbe(...args),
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

import { getAction } from "@/platform/actions";
import { registerVcsActions } from "../actions";
import { VcsDialogHost } from "../dialogs";
import { GitToolWindow } from "../GitLog";
import { useGitLog } from "../logStore";
import { notifyUpdated } from "../ops";
import { useVcs } from "../store";
import { dateGroup, incomingTree, SvnIncomingPanel } from "../svnIncoming";
import {
  addSvnUpdate,
  SvnUpdateInfo,
  updateGroupOf,
  updateTree,
  useSvnUpdates,
  type UpdateNode,
} from "../svnUpdateInfo";
import { formatVersion, newerFormats, SvnWorkingCopiesPanel } from "../svnWorkingCopies";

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
  mocks.fsProbe.mockResolvedValue({ status: "ok", data: { size: 1, binary: false, tooLarge: false } });
  mocks.confirmDialog.mockResolvedValue(true);
});

afterEach(() => {
  vi.clearAllMocks();
  useSvnUpdates.setState({ updates: [] });
  useGitLog.setState({ tab: "log" });
});

const lastMenu = () =>
  (mocks.contextMenu.mock.calls.at(-1)![1] as { label?: string; run?: () => void }[]).filter((i) => i.label);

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
        .slice(2, 5),
    ).toEqual(["Cleanup", "Configure Branches", "Merge From…"]);
    expect(app.getByRole("button", { name: "Merge From…" }).className).toMatch(/boldLink/);
    expect(within(screen.getByRole("region", { name: `${A}/vendor` })).getByText("External")).toBeInTheDocument();
    const feature = within(screen.getByRole("region", { name: `${A}/feature` }));
    expect(feature.getByText("Switched")).toBeInTheDocument();
    expect(feature.queryByText("Working copy root")).toBeNull();
    const broken = within(screen.getByRole("region", { name: B }));
    expect(broken.getByRole("alert")).toHaveTextContent("E155036: upgrade required");
    expect(broken.queryByRole("button", { name: "Cleanup" })).toBeNull();
    // IntelliJ's "Svn Roots Detection Errors" balloon, its Fix it showing this tab.
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Errors found while detecting Subversion working copies.", sticky: true }),
    );
    const fixIt = (mocks.notify.mock.calls.at(-1)![0] as { actions: { label: string; run: () => void }[] }).actions[0]!;
    expect(fixIt.label).toBe("Fix it");
    // The toolbar has Refresh only, at the left.
    const toolbar = screen.getByRole("toolbar", { name: "Working Copies" });
    expect(toolbar).toHaveAttribute("aria-orientation", "vertical");
    expect(
      within(toolbar)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Refresh"]);
  });

  it("fixes the depth after IntelliJ's confirmation and changes the format", async () => {
    mocks.svnWorkingCopyInfo.mockResolvedValue({ status: "ok", data: [info({ depth: "files" })] });
    render(
      <>
        <VcsDialogHost />
        <SvnWorkingCopiesPanel />
      </>,
    );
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
        { revision: "HEAD", depth: "infinity", setDepth: true },
        expect.anything(),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    const dialog = await screen.findByRole("dialog", { name: "Convert Working Copy Format" });
    fireEvent.click(within(dialog).getByLabelText("1.15 format"));
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "OK" })));
    await waitFor(() => expect(mocks.svnUpgrade).toHaveBeenCalledWith(7300, A, "1.15"));
  });
});

// ---------------------------------------------------------------------------

const labels = (node: UpdateNode): string[] => [node.label, ...(node.children ?? []).flatMap(labels)];

describe("Update Info of a Subversion update", () => {
  it("files svn's letters into IntelliJ's groups", () => {
    expect(
      [
        "U   ",
        " U  ",
        "A   ",
        "D   ",
        "G   ",
        " G  ",
        "C   ",
        " C  ",
        "   C",
        "AC  ",
        "R   ",
        "E   ",
        "restored",
        "skipped",
      ].map(updateGroupOf),
    ).toEqual([
      "updated",
      "updated",
      "created",
      "deleted",
      "merged",
      "merged",
      "conflicts",
      "propertyConflicts",
      "treeConflicts",
      "conflicts",
      "notInRepository",
      null,
      "restored",
      "skipped",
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
    ]);
    expect(labels(tree)).toEqual([
      // swap.txt, deleted and added again, is one item.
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

  it("opens from the balloon's View, with IntelliJ's toolbar, menu, double-click and diff", async () => {
    await notifyUpdated([], "vcs.remote", 2, [
      {
        root: A,
        files: [
          { path: `${A}/a.txt`, action: "U   " },
          { path: `${A}/new.txt`, action: "A   " },
        ],
        from: "4",
        to: "6",
      },
    ]);
    const balloon = mocks.notify.mock.calls.at(-1)![0] as {
      title: string;
      actions: { label: string; run: () => void }[];
    };
    expect(balloon.title).toBe("2 Files Updated");
    expect(balloon.actions.map((a) => a.label)).toEqual(["View"]);
    const [update] = useSvnUpdates.getState().updates;
    // IntelliJ adds the tab without selecting it; View selects it.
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
    const file = await screen.findByText(`${A}/a.txt`);
    fireEvent.doubleClick(file);
    await waitFor(() => expect(mocks.openFile).toHaveBeenCalledWith(`${A}/a.txt`, { focus: true }));
    mocks.fsProbe.mockResolvedValueOnce({ status: "error", error: { kind: "notFound", message: "gone" } });
    fireEvent.doubleClick(screen.getByText(`${A}/new.txt`));
    await waitFor(() =>
      expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: `${A}/new.txt no longer exists` })),
    );

    fireEvent.mouseDown(screen.getByText(`${A}/a.txt`), { button: 0 });
    fireEvent.contextMenu(screen.getByText(`${A}/a.txt`));
    expect(lastMenu().map((i) => i.label)).toEqual(["Jump to Source", "Delete", "Show Diff"]);
    act(() => lastMenu()[2]!.run!());
    const [diff] = mocks.openVcsDiff.mock.calls.at(-1)! as [
      { path: string; left: unknown; right: unknown; chain: unknown[] },
    ];
    expect(diff).toMatchObject({
      path: `${A}/a.txt`,
      left: { type: "rev", rev: "4", label: "Before update" },
      right: { type: "rev", rev: "6", label: "After update" },
    });
    expect(diff.chain).toHaveLength(2);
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

describe("Incoming", () => {
  it("groups revisions by date as IntelliJ does", () => {
    expect(
      [
        NOW,
        NOW - DAY, // Tuesday
        NOW - 3 * DAY, // Sunday, this week
        NOW - 4 * DAY, // Saturday: last week
        NOW - 10 * DAY, // Sunday of last week
        NOW - 20 * DAY,
        new Date(2025, 11, 20).getTime(),
      ].map((t) => dateGroup(t, NOW)),
    ).toEqual(["Today", "Tuesday", "Sunday", "Last Week", "Last Week", "November", "December 2025"]);
    const byUser = incomingTree([revision(A, 3, NOW), revision(B, 2, NOW - DAY, "bob")], "user", NOW);
    expect(byUser.map((g) => [g.label, g.children!.map((c) => c.label)])).toEqual([
      ["alice", ["#3"]],
      ["bob", ["#2"]],
    ]);
  });

  it("shows every working copy's revisions in one tree with IntelliJ's toolbar, menu and diffs", async () => {
    mocks.svnIncomingRevisions.mockResolvedValue({
      status: "ok",
      data: {
        revisions: [revision(A, 7, Date.now(), "alice", "Fix\nthe build"), revision(B, 4, Date.now(), "bob")],
        errors: [{ root: "/w/broken", message: "E170013: unable to connect" }],
      },
    });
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
    expect(screen.queryByText(/incoming change/)).toBeNull();

    fireEvent.mouseDown(screen.getByText("Fix // the build"), { button: 0 });
    const changes = screen.getByRole("listbox", { name: "Changed files" });
    expect(within(changes).getByText("/trunk/f7.txt")).toBeInTheDocument();
    fireEvent.doubleClick(within(changes).getByText("/trunk/f7.txt"));
    expect(mocks.openVcsDiff.mock.calls.at(-1)![0]).toMatchObject({
      path: `${A}/f7.txt`,
      left: { type: "rev", rev: "6" },
      right: { type: "rev", rev: "7" },
    });

    fireEvent.click(within(toolbar).getByRole("button", { name: "Copy Revision Number" }));
    expect(mocks.writeClipboardText).toHaveBeenCalledWith("7");
    fireEvent.contextMenu(screen.getByText("Fix // the build"));
    expect(lastMenu().map((i) => i.label)).toEqual([
      "Refresh",
      "Show Details",
      "Update Project",
      "Copy Revision Number",
    ]);
    act(() => lastMenu()[2]!.run!());
    expect(mocks.executeAction).toHaveBeenCalledWith("vcs.update", undefined);
  });

  it("says there are no incoming changes", async () => {
    mocks.svnIncomingRevisions.mockResolvedValue({ status: "ok", data: { revisions: [], errors: [] } });
    render(<SvnIncomingPanel />);
    expect(await screen.findByText("There are no incoming changes")).toBeInTheDocument();
  });
});
