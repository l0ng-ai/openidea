import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
const { apply, drop, list, files, action, menu } = vi.hoisted(() => ({
  apply: vi.fn(),
  drop: vi.fn(),
  list: vi.fn(),
  files: vi.fn(),
  action: vi.fn(),
  menu: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsStashes: list,
      vcsCommitFiles: files,
    },
  };
});
vi.mock("../changeOps", async (original) => ({
  ...(await original<typeof import("../changeOps")>()),
  applyStash: apply,
  dropStash: drop,
}));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: action,
}));
vi.mock("@/ui", async (original) => ({
  ...(await original<typeof import("@/ui")>()),
  showContextMenu: menu,
}));
import { StashesPanel } from "../StashesPanel";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { useCommit } from "../commitStore";
import { focusedDiffSource } from "../diffSource";
import { useVcs } from "../store";
import { useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";

const initialKeymap = useKeymap.getState();
const initialPlatform = usePlatform.getState();
afterEach(() => {
  useKeymap.setState(initialKeymap, true);
  usePlatform.setState(initialPlatform, true);
});

beforeEach(() => {
  useProject.setState({ settings: null });
  apply.mockReset();
  drop.mockReset();
  action.mockReset();
  menu.mockReset();
  files.mockReset().mockResolvedValue({
    status: "ok",
    data: [{ path: "src/app.ts", kind: "modified", oldPath: null }],
  });
  list.mockReset().mockImplementation((repo: string) =>
    Promise.resolve({
      status: "ok",
      data: [
        {
          index: 0,
          message: `On main: ${repo.endsWith("front") ? "First" : "Second"}`,
          timeMs: 0,
          id: `${repo}-stash`,
          base: `${repo}-base`,
        },
      ],
    }),
  );
  useVcs.setState({ root: "/p", roots: ["/p/front", "/p/back"], repo: "/p/front" });
  useCommit.setState({ diffPreview: false });
  localStorage.removeItem("openidea.vcs.stash.groupByDir");
  localStorage.removeItem("openidea.vcs.stash.groupByModule");
});

it("lists stashes from every root and applies the selected row in its own repository", async () => {
  render(<StashesPanel />);
  expect(await screen.findByText("First")).toBeInTheDocument();
  expect(await screen.findByText("Second")).toBeInTheDocument();
  act(() => useVcs.setState({ repo: "/p/back" }));
  await screen.findByText("First");
  fireEvent.click(screen.getByRole("button", { name: "Apply Stash" }));
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ index: 0, id: "/p/front-stash" }), false, "/p/front");
});

it("marks each repository's stashes with the repository's colour", async () => {
  const { container } = render(<StashesPanel />);
  await screen.findByText("Second");
  const colours = [...container.querySelectorAll<HTMLElement>("[data-repo-color]")];
  // Roots in project order: front, then back.
  expect(colours.map((c) => [c.closest('[role="treeitem"]')?.textContent, c.style.background])).toEqual([
    ["front1", "var(--repo-color-1)"],
    ["back1", "var(--repo-color-2)"],
  ]);
});

it("keeps the selected stash when a refresh inserts a new entry above it", async () => {
  render(<StashesPanel />);
  const original = await screen.findByText("First");
  fireEvent.mouseDown(original, { button: 0 });
  list.mockImplementation(async (repo: string) => ({
    status: "ok",
    data:
      repo === "/p/front"
        ? [
            { index: 0, message: "On main: New", timeMs: 1, id: "new", base: "/p/front-base" },
            { index: 1, message: "On main: First", timeMs: 0, id: "/p/front-stash", base: "/p/front-base" },
          ]
        : [],
  }));
  act(() => useVcs.setState((state) => ({ version: state.version + 1 })));
  expect(await screen.findByText("New")).toBeInTheDocument();
  expect(screen.getByText("First").closest('[role="treeitem"]')).toHaveAttribute("aria-selected", "true");
  fireEvent.click(screen.getByRole("button", { name: "Apply Stash" }));
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ index: 1, id: "/p/front-stash" }), false, "/p/front");
});

it("disables stale stash actions while another repository is loading", async () => {
  render(<StashesPanel />);
  await screen.findByText("First");
  let resolve!: (value: unknown) => void;
  list.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  act(() => useVcs.setState({ root: "/other", roots: ["/other"], repo: "/other" }));
  expect(screen.queryByText("First")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Apply Stash" })).toBeDisabled();
  await act(async () => {
    resolve({ status: "ok", data: [{ index: 0, message: "On main: New project", timeMs: 0, id: "n", base: "b" }] });
  });
  await screen.findByText("New project");
  fireEvent.click(screen.getByRole("button", { name: "Apply Stash" }));
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ index: 0, id: "n" }), false, "/other");
});

it("shows the selected stash's files and opens their diff without applying the stash", async () => {
  render(<StashesPanel />);
  fireEvent.mouseDown(await screen.findByText("Second"), { button: 0 });
  const file = await within(await screen.findByRole("tree", { name: "Changed files" })).findByText("app.ts");
  expect(files).toHaveBeenCalledWith("/p/back", "/p/back-stash");
  expect(apply).not.toHaveBeenCalled();
  fireEvent.doubleClick(file);
  expect(action).toHaveBeenCalledTimes(1);
  const [
    command,
    {
      changes: [change],
    },
  ] = action.mock.calls[0]!;
  expect(command).toBe("vcs.stash.showDiff");
  expect(change).toMatchObject({ path: "src/app.ts", before: "/p/back-base", after: "/p/back-stash" });
});

it("switches a stash's file list between flat and directory views", async () => {
  list.mockResolvedValueOnce({
    status: "ok",
    data: [{ index: 0, message: "On main: Folders", timeMs: 0, id: "stash", base: "base", untracked: "untracked" }],
  });
  files.mockImplementation(async (_repo, revision) => ({
    status: "ok",
    data:
      revision === "untracked"
        ? [{ path: "notes/readme.md", kind: "added", oldPath: null }]
        : [
            { path: "src/app.ts", kind: "modified", oldPath: null },
            { path: "src/lib/util.ts", kind: "modified", oldPath: null },
          ],
  }));
  render(<StashesPanel />);
  const tree = await screen.findByRole("tree", { name: "Changed files" });
  // Flat by default: files sit directly under their groups, with the folder as a detail.
  expect(await within(tree).findByText("app.ts")).toBeInTheDocument();
  expect(within(tree).getByText("util.ts")).toBeInTheDocument();
  expect(within(tree).getByText("src/lib")).toBeInTheDocument();
  expect(within(tree).queryByText("lib")).toBeNull();
  expect(within(tree).getByText("Untracked Files")).toBeInTheDocument();
  expect(within(tree).getByText("readme.md")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "View Options" }));
  const directory = menu.mock.calls.at(-1)![1].find((item: { label?: string }) => item.label === "Directory");
  expect(directory.checked).toBe(false);
  act(() => directory.run());
  expect(localStorage.getItem("openidea.vcs.stash.groupByDir")).toBe("true");
  expect(within(tree).getByText("src")).toBeInTheDocument();
  expect(within(tree).getByText("lib")).toBeInTheDocument();
  expect(within(tree).queryByText("src/lib")).toBeNull();
  expect(within(tree).getByText("notes")).toBeInTheDocument();

  fireEvent.mouseDown(within(tree).getByText("src"), { button: 0 });
  fireEvent.click(screen.getByRole("button", { name: "Show Diff" }));
  const [command, request] = action.mock.calls.at(-1)!;
  expect(command).toBe("vcs.stash.showDiff");
  expect(request.changes.map((c: { path: string }) => c.path).sort()).toEqual(["src/app.ts", "src/lib/util.ts"]);

  fireEvent.click(screen.getByRole("button", { name: "View Options" }));
  const off = menu.mock.calls.at(-1)![1].find((item: { label?: string }) => item.label === "Directory");
  expect(off.checked).toBe(true);
  act(() => off.run());
  expect(localStorage.getItem("openidea.vcs.stash.groupByDir")).toBe("false");
  expect(within(tree).getByText("src/lib")).toBeInTheDocument();
  expect(within(tree).queryByText("lib")).toBeNull();
});

it("offers Module grouping alongside Directory", async () => {
  const previousProject = useProject.getState().project;
  const previousRoots = useProjectRoots.getState();
  useProjectRoots.setState({ root: "/p", detected: [], attached: [] });
  useProject.setState({
    project: {
      name: "p",
      root: "/p",
      trusted: true,
      isGit: true,
      settings: {},
      workspace: { version: 1, name: "p", projects: ["/p/front", "/p/back"] },
    } as never,
  });
  useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"] });
  list.mockResolvedValueOnce({
    status: "ok",
    data: [{ index: 0, message: "On main: Modules", timeMs: 0, id: "stash", base: "base", untracked: "untracked" }],
  });
  files.mockImplementation(async (_repo, revision) => ({
    status: "ok",
    data:
      revision === "untracked"
        ? [{ path: "notes/readme.md", kind: "added", oldPath: null }]
        : [
            { path: "front/src/app.ts", kind: "modified", oldPath: null },
            { path: "back/src/util.ts", kind: "modified", oldPath: null },
          ],
  }));
  try {
    render(<StashesPanel />);
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    fireEvent.click(screen.getByRole("button", { name: "View Options" }));
    const moduleItem = menu.mock.calls.at(-1)![1].find((item: { label?: string }) => item.label === "Module");
    expect(moduleItem.checked).toBe(false);
    act(() => moduleItem.run());
    expect(localStorage.getItem("openidea.vcs.stash.groupByModule")).toBe("true");
    expect(await within(tree).findByText("front")).toBeInTheDocument();
    expect(within(tree).getByText("back")).toBeInTheDocument();
    expect(within(tree).getByText("app.ts")).toBeInTheDocument();
    expect(within(tree).getByText("util.ts")).toBeInTheDocument();
    // Untracked files outside every module stay at the top level of their group.
    expect(within(tree).getByText("Untracked Files")).toBeInTheDocument();
    expect(within(tree).getByText("readme.md")).toBeInTheDocument();

    fireEvent.mouseDown(within(tree).getByText("front"), { button: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Show Diff" }));
    const [command, request] = action.mock.calls.at(-1)!;
    expect(command).toBe("vcs.stash.showDiff");
    expect(request.changes.map((c: { path: string }) => c.path)).toEqual(["front/src/app.ts"]);
  } finally {
    useProject.setState({ project: previousProject });
    useProjectRoots.setState(previousRoots);
  }
});

it("uses the separate saved revision for stashed untracked files", async () => {
  list.mockResolvedValueOnce({
    status: "ok",
    data: [{ index: 0, message: "On main: First", timeMs: 0, id: "stash", base: "base", untracked: "untracked" }],
  });
  files.mockImplementation(async (_repo, revision) => ({
    status: "ok",
    data: revision === "untracked" ? [{ path: "notes.txt", kind: "added", oldPath: null }] : [],
  }));
  render(<StashesPanel />);
  expect(await screen.findByText("Untracked Files")).toBeInTheDocument();
  fireEvent.doubleClick(await screen.findByText("notes.txt"));
  expect(files).toHaveBeenCalledWith("/p/front", "untracked");
  const [
    ,
    {
      changes: [change],
    },
  ] = action.mock.calls[0]!;
  expect(change).toMatchObject({ path: "notes.txt", before: null, after: "untracked", repo: "/p/front" });
});

it("routes Show Diff to the selected stash file while its tree has focus", async () => {
  render(<StashesPanel />);
  const file = await screen.findByText("app.ts");
  const tree = screen.getByRole("tree", { name: "Changed files" });
  fireEvent.mouseDown(file, { button: 0 });
  tree.focus();
  await focusedDiffSource()!.show!();
  expect(action).toHaveBeenLastCalledWith("vcs.stash.showDiff", {
    index: 0,
    changes: [expect.objectContaining({ repo: "/p/front", after: "/p/front-stash" })],
    chain: expect.any(Array),
    dialogLifetime: undefined,
  });
  tree.blur();
  expect(focusedDiffSource()).toBeNull();
});

it("passes a multi-file selection to diff, compare and apply actions", async () => {
  useProject.setState({ settings: { vcs: { git: { stashDiffTarget: "parent" } } } } as Parameters<
    typeof useProject.setState
  >[0]);
  files.mockResolvedValue({
    status: "ok",
    data: ["app.ts", "config.ts", "other.ts"].map((path) => ({ path, kind: "modified", oldPath: null })),
  });
  render(<StashesPanel />);
  const first = await screen.findByText("app.ts");
  const second = screen.getByText("config.ts");
  fireEvent.mouseDown(first, { button: 0 });
  fireEvent.mouseDown(second, { button: 0, shiftKey: true });

  fireEvent.click(screen.getByRole("button", { name: "Show Diff" }));
  const [command, { changes: selected, chain }] = action.mock.calls[0]!;
  expect(command).toBe("vcs.stash.showDiff");
  expect(selected.map((c: { path: string }) => c.path)).toEqual(["app.ts", "config.ts"]);
  expect(chain).toEqual(selected);
  fireEvent.contextMenu(first);
  expect(menu.mock.calls[0]![1]).toContainEqual(
    expect.objectContaining({
      action: "vcs.stash.compareWithLocal",
      arg: { index: 0, changes: selected, chain: selected },
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Apply Selected Changes" }));
  expect(action).toHaveBeenCalledWith("vcs.log.changes.apply", selected);
  expect(apply).not.toHaveBeenCalled();
});

it("ignores stale file results when switching stashes", async () => {
  let resolve!: (value: unknown) => void;
  files.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  render(<StashesPanel />);
  fireEvent.mouseDown(await screen.findByText("Second"), { button: 0 });
  expect(await screen.findByText("app.ts")).toBeInTheDocument();
  await act(async () => {
    resolve({ status: "ok", data: [{ path: "stale.ts", kind: "modified", oldPath: null }] });
  });
  expect(screen.queryByText("stale.ts")).not.toBeInTheDocument();
});

it("shows repository names as written in Chinese", async () => {
  const { _resetI18nForTests, setLocale, tx } = await import("@/platform/i18n");
  await setLocale("zh");
  try {
    // Precondition: the zh catalog translates the word, so a translated label would differ.
    expect(tx("dev")).not.toBe("dev");
    useVcs.setState({ roots: ["/p/dev", "/p/test"], repo: "/p/dev" });
    render(<StashesPanel />);
    expect(await screen.findByRole("button", { name: tx("Repository") })).toHaveTextContent(/^dev$/);
  } finally {
    _resetI18nForTests();
  }
});

it.each([
  ["macos", "intellij-macos", "Backspace"],
  ["windows", "intellij-windows", "Delete"],
] as const)("drops the selected stash with the keymap's Delete key (%s)", async (os, preset, key) => {
  usePlatform.setState({ os });
  useKeymap.setState({ preset, overrides: {} });
  render(<StashesPanel />);
  fireEvent.mouseDown(await screen.findByText("Second"), { button: 0 });
  const stashes = screen.getByRole("tree", { name: "Stashes" });
  if (os === "windows") {
    // Backspace is not a delete key in the Windows keymap.
    fireEvent.keyDown(stashes, { key: "Backspace", code: "Backspace" });
    expect(drop).not.toHaveBeenCalled();
  }
  fireEvent.keyDown(stashes, { key, code: key });
  expect(drop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "/p/back-stash" }), "/p/back");
});

it("leaves the Delete key to the stash's files, the toolbar and the speed search", async () => {
  usePlatform.setState({ os: "macos" });
  useKeymap.setState({ preset: "intellij-macos", overrides: {} });
  render(<StashesPanel />);
  const file = await screen.findByText("app.ts");
  fireEvent.mouseDown(file, { button: 0 });
  fireEvent.keyDown(screen.getByRole("tree", { name: "Changed files" }), { key: "Delete", code: "Delete" });
  fireEvent.keyDown(screen.getByRole("button", { name: "Drop Stash" }), { key: "Delete", code: "Delete" });
  const stashes = screen.getByRole("tree", { name: "Stashes" });
  fireEvent.keyDown(stashes, { key: "s", code: "KeyS" });
  fireEvent.keyDown(stashes, { key: "Backspace", code: "Backspace" });
  // Holding ⌫ on after the query is empty.
  fireEvent.keyDown(stashes, { key: "Backspace", code: "Backspace", repeat: true });
  expect(drop).not.toHaveBeenCalled();
});
