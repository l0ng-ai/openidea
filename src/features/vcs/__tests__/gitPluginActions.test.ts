import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { Branch } from "@/bindings";
import { createMemoryBackend } from "@/editor/core/backend";
import { EditorController, useTabs } from "@/editor/core/controller";
import { initialTabsState } from "@/editor/core/model/tabs";
import { registerAction } from "@/platform/actions";
import { clearContext, getContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { resolveMenuItems } from "@/ui/Menu";
import { provideEditorService } from "@/workbench/contributions";
import {
  openRevisionComparison,
  provideRevisionComparisonService,
  registerGitBranchAction,
} from "@/workbench/gitActions";
import { branchMenu, inRepo, mergedBranchMenu } from "../branchMenu";
import { openGitRevisionComparison } from "../operations";
import { useVcs } from "../store";
import { installVcsArgContext } from "../vcsArgContext";

const initial = useVcs.getState();
const first = "/work/repo";
const second = "/work/another";
const svn = "/work/working-copy";
const remote: Branch = {
  name: "origin/topic/release",
  remote: true,
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: null,
};
const title = "Compare Clicked Branch";
const id = "plugin.example.compare";

afterEach(() => {
  clearMocks();
  useVcs.setState(initial);
});

describe("Git plugin branch menus", () => {
  it("captures the clicked remote ref and repository independently of the selected repository", async () => {
    useVcs.setState({ roots: [first, second], repo: first });
    const run = vi.fn();
    const done = vi.fn();
    const offAction = registerAction({ id, title, run });
    const offMenu = registerGitBranchAction("git.branch.context", { id, title });
    try {
      const items = inRepo(second, branchMenu(remote, "main", done, { repo: second }));
      const item = items.find((i) => "label" in i && i.label === title);
      expect(item).toMatchObject({ verbatim: true });
      resolveMenuItems(item ? [item] : [])[0]?.run?.();
      await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith(
          expect.objectContaining({
            arg: {
              gitAction: {
                repositories: [second],
                branch: { name: remote.name, fullRef: "refs/remotes/origin/topic/release", remote: true },
              },
            },
          }),
        ),
      );
      expect(useVcs.getState().repo).toBe(first);
    } finally {
      offMenu();
      offAction();
    }
  });

  it("passes a common local branch and only its Git roots, respecting the menu when expression", async () => {
    useVcs.setState({ roots: [first, second, svn], repo: svn, kinds: { [svn]: "subversion" } });
    const previous = getContext().vcsKind;
    setContext("vcsKind", "subversion");
    const offContext = installVcsArgContext();
    const run = vi.fn();
    const offAction = registerAction({ id, title, when: "vcsKind == git", run });
    const offHiddenAction = registerAction({ id: "plugin.example.hidden", title: "Hidden", run: vi.fn() });
    const offMenu = registerGitBranchAction("git.branch.context", { id, title: "Delete", when: "vcsKind == git" });
    const hidden = registerGitBranchAction("git.branch.context", {
      id: "plugin.example.hidden",
      title: "Hidden",
      when: "false",
    });
    try {
      const branch = { name: "topic/release", remote: false, current: true, favorite: false, upstream: false };
      const local = { ...remote, name: branch.name, remote: false, current: true };
      const menu = mergedBranchMenu(local, branch, [first, second, svn], branch.name, [
        { repo: first, branch: local },
        { repo: second, branch: { ...local, name: "another-branch" } },
      ]);
      const item = menu.find((i) => i.kind === "action" && i.action === id);
      resolveMenuItems(item ? [item] : [])[0]?.run?.();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith(
          expect.objectContaining({
            ctx: expect.objectContaining({ vcsKind: "git" }),
            arg: {
              gitAction: {
                repositories: [first, second],
                branch: { name: branch.name, fullRef: "refs/heads/topic/release", remote: false },
              },
            },
          }),
        ),
      );
      expect(menu.some((i) => "label" in i && i.label === "Hidden")).toBe(false);
      expect(
        branchMenu(remote, "main", undefined, { repo: svn }).some((i) => i.kind === "action" && i.action === id),
      ).toBe(false);
    } finally {
      hidden();
      offHiddenAction();
      offMenu();
      offAction();
      offContext();
      if (previous === undefined) clearContext("vcsKind");
      else setContext("vcsKind", previous);
    }
  });
});

it("opens the native comparison in the named Git repository and propagates a window error", async () => {
  useVcs.setState({ roots: [first, second, svn], repo: first, kinds: { [svn]: "subversion" } });
  const received = vi.fn();
  let fail = false;
  mockIPC((command, args) => {
    if (command !== "window_open_comparison") return null;
    received(args);
    if (fail) throw new Error("Window could not open");
    return null;
  });
  const off = provideRevisionComparisonService(openGitRevisionComparison);
  try {
    const left = "a".repeat(40);
    const right = "b".repeat(40);
    const request = { repository: second, left, right, leftLabel: "Merge base" };
    await openRevisionComparison(request);
    expect(received).toHaveBeenCalledWith(
      expect.objectContaining({
        comparison: {
          repo: second,
          from: { rev: left, label: "Merge base" },
          to: { rev: right, label: "bbbbbbbb" },
          scope: null,
        },
      }),
    );
    await expect(openRevisionComparison({ ...request, repository: svn })).rejects.toThrow();
    expect(received).toHaveBeenCalledOnce();
    fail = true;
    await expect(openRevisionComparison(request)).rejects.toThrow("Window could not open");
  } finally {
    off();
  }
});

describe("Git plugin comparison editor", () => {
  const project = { root: "/work", name: "work", isGit: true, trusted: true } as NonNullable<
    ReturnType<typeof useProject.getState>["project"]
  >;
  const previousProject = useProject.getState();
  const comparison = { repository: second, left: "a".repeat(40), right: "b".repeat(40), leftLabel: "Merge base" };
  const nativeWindow = vi.fn();
  let controller: EditorController;
  let dispose: () => void;

  beforeEach(() => {
    useProject.setState({ project, opening: false });
    useVcs.setState({ roots: [first, second, svn], repo: first, kinds: { [svn]: "subversion" } });
    nativeWindow.mockClear();
    mockWindows("main");
    mockIPC((command, args) => (command === "window_open_comparison" ? nativeWindow(args) : null), {
      shouldMockEvents: true,
    });
    controller = new EditorController(createMemoryBackend({}));
    controller.start();
    provideEditorService({
      openInput: (input, options) => controller.openInput(input, options),
      openTabs: () => controller.openTabs(),
      activeInput: () => controller.activeInput(),
      openFile: (path, options) => controller.openFile(path, options),
      saveAll: async () => {},
      activePath: () => null,
      activeCursor: () => null,
    });
    dispose = provideRevisionComparisonService(openGitRevisionComparison);
  });

  afterEach(() => {
    dispose();
    provideEditorService(undefined);
    controller.stop();
    useTabs.setState(initialTabsState(), true);
    useProject.setState(previousProject);
  });

  it("focuses the existing comparison when it is opened with different labels", async () => {
    await openRevisionComparison(comparison, "editor");
    const opened = controller.activeInput()!;
    expect(opened.kind).toBe("revisionComparison");
    expect(opened.data).toMatchObject({ from: { label: "Merge base" }, to: { label: "bbbbbbbb" } });
    expect(controller.activeInput({ previewOnly: true })).toBeNull();
    await controller.openInput({ kind: "other", key: "other" }, { focus: false });

    await openRevisionComparison({ ...comparison, left: comparison.left.toUpperCase(), leftLabel: "Base" }, "editor");

    expect(controller.activeInput()?.key).toBe(opened.key);
    expect(controller.openTabs().filter((tab) => tab.input.kind === opened.kind)).toHaveLength(1);
    expect(nativeWindow).not.toHaveBeenCalled();
  });

  it("keeps different hashes, sides and repositories in separate tabs", async () => {
    await openRevisionComparison(comparison, "editor");
    await openRevisionComparison({ ...comparison, left: comparison.right, right: comparison.left }, "editor");
    await openRevisionComparison({ ...comparison, repository: first }, "editor");
    await openRevisionComparison({ ...comparison, right: "c".repeat(40) }, "editor");

    const tabs = controller.openTabs().map((tab) => tab.input);
    expect(tabs).toHaveLength(4);
    expect(new Set(tabs.map((tab) => tab.key)).size).toBe(4);
  });

  it.each([svn, "/unmapped"])("rejects the unmapped or non-Git repository %s", async (repository) => {
    await expect(openRevisionComparison({ ...comparison, repository }, "editor")).rejects.toThrow();
    expect(controller.openTabs()).toHaveLength(0);
    expect(nativeWindow).not.toHaveBeenCalled();
  });

  it("rejects a late request after its project closed even if the Git roots are still cached", async () => {
    useProject.setState({ project: null });
    await expect(openRevisionComparison(comparison, "editor")).rejects.toThrow();
    expect(controller.openTabs()).toHaveLength(0);
    expect(nativeWindow).not.toHaveBeenCalled();
  });

  it("propagates the editor's project close guard", async () => {
    const closing = await controller.prepareClose();
    try {
      await expect(openRevisionComparison(comparison, "editor")).rejects.toThrow("The project is closing");
      expect(controller.openTabs()).toHaveLength(0);
    } finally {
      closing.cancel();
    }
  });

  it("rejects an editor request superseded by a project switch", async () => {
    const opening = openRevisionComparison(comparison, "editor");
    useProject.setState({ project: { ...project, root: "/different" } });
    await expect(opening).rejects.toThrow();
    expect(controller.openTabs()).toHaveLength(0);
    expect(nativeWindow).not.toHaveBeenCalled();
  });
});
