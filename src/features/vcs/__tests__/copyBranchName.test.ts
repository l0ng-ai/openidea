import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction, getAction, isActionEnabled, registerAction, registerActions } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { provideNotificationService } from "@/workbench/contributions";
import { resolveMenuItems } from "@/ui/Menu";
import { branchMenu, inRepo, mergedBranchMenu } from "../branchMenu";
import { copyBranchNameActions } from "../copyBranchName";
import { useVcs } from "../store";

const writeText = vi.fn(async (_text: string) => undefined);
const hint = vi.fn();
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("navigator", { clipboard: { writeText }, userAgent: navigator.userAgent });
  provideNotificationService({ notify: vi.fn() });
  setContext("vcsAvailable", true);
  useVcs.setState({
    roots: ["/w/api", "/w/web"],
    repo: "/w/api",
    heads: {
      "/w/api": { head: "feature/login", headCommit: "a1" },
      "/w/web": { head: "main", headCommit: "b2" },
    },
  });
  disposers.push(
    registerActions(copyBranchNameActions),
    registerAction({ id: "editor.showHint", title: "Hint", run: ({ arg }) => hint(arg) }),
  );
});

afterEach(() => {
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
  useVcs.setState({ roots: [], repo: null, heads: {} });
  clearContext("vcsAvailable");
  vi.unstubAllGlobals();
});

describe("Copy Branch Name", () => {
  it("copies the selected repository's current branch", async () => {
    await executeAction("vcs.copyBranchName");
    await vi.waitFor(() => expect(hint).toHaveBeenCalledWith({ text: "Copied feature/login" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("feature/login");
  });

  it("copies the branch of the repository the action was invoked for", async () => {
    await executeAction("vcs.copyBranchName", { repo: "/w/web" });
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("main"));
  });

  it("is disabled on a detached HEAD", () => {
    useVcs.setState({ heads: { "/w/api": { head: null, headCommit: "a1" } } });
    expect(isActionEnabled(getAction("vcs.copyBranchName")!)).toBe(false);
    useVcs.setState({ heads: { "/w/api": { head: "dev", headCommit: "a1" } } });
    expect(isActionEnabled(getAction("vcs.copyBranchName")!)).toBe(true);
  });

  it("is IntelliJ's Vcs.CopyCurrentBranchName", () => {
    expect(IDEA_ACTIONS["Vcs.CopyCurrentBranchName"]).toBe("vcs.copyBranchName");
  });

  it.each(["current", "merged", "remote"])(
    "copies the selection from a %s menu without changing repository",
    async (kind) => {
      const current = {
        name: "main",
        current: true,
        remote: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        lastCommitMs: null,
      };
      const remote = { ...current, name: "origin/topic", remote: true, current: false };
      const selected = [current, remote, current].map((branch) => ({ repo: "/w/web", branch }));
      const done = vi.fn();
      const menu =
        kind === "merged"
          ? mergedBranchMenu(
              current,
              { ...current, favorite: false, upstream: false },
              ["/w/api", "/w/web"],
              "main",
              selected,
              done,
            )
          : inRepo(
              "/w/web",
              branchMenu(kind === "remote" ? remote : current, "main", done, { repo: "/w/web", selected }),
            );
      const copy = resolveMenuItems(menu).find((item) => item.label === "Copy Branch Name");
      expect(copy).toBeDefined();
      copy?.run?.();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
      expect(writeText).toHaveBeenCalledWith("main\norigin/topic");
      expect(done).toHaveBeenCalledOnce();
      expect(useVcs.getState().repo).toBe("/w/api");
    },
  );

  it("copies one or multiple deduplicated selected branch names via vcs.copySelectedBranchName", async () => {
    await executeAction("vcs.copySelectedBranchName", "origin/main");
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("origin/main"));

    writeText.mockClear();
    await executeAction("vcs.copySelectedBranchName", ["feature/a", "feature/b", "feature/a"]);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("feature/a\nfeature/b"));
  });
});
