import { describe, expect, it } from "vitest";
import type { AgentTask } from "@/bindings";
import { isExternalWorktreeTask, isReadOnlyChange } from "../worktreePath";
import { commandTitle, resolveToolPath, shortTitle } from "./shared";

const task = { cwd: "/repo/app" } as AgentTask;

describe("commandTitle", () => {
  it("drops a cd into the task's own folder", () => {
    expect(commandTitle(task, "cd /repo/app && git grep -n foo")).toEqual({ title: "git grep -n foo", dir: null });
    expect(commandTitle(task, "cd . ; ls")).toEqual({ title: "ls", dir: null });
  });

  it("keeps another folder as the place the command ran", () => {
    expect(commandTitle(task, "cd /repo/app-icons && pnpm test")).toEqual({
      title: "pnpm test",
      dir: "/repo/app-icons",
    });
    expect(commandTitle(task, `cd "/repo/my app/" && ls`)).toEqual({ title: "ls", dir: "/repo/my app" });
  });

  it("preserves a provider title when the command is missing", () => {
    const label = "Inspect the project and report the current branch";
    expect(commandTitle(task, null, label)).toEqual({ title: label, dir: null });
  });

  it("preserves a chain with unrecognised steps", () => {
    expect(commandTitle(task, "git status && cd x && ls")).toEqual({
      title: "git status && cd x && ls",
      dir: null,
    });
    expect(commandTitle(task, "cd /tmp")).toEqual({ title: "cd /tmp", dir: null });
    expect(commandTitle(task, "cat /repo/app/src/a.ts")).toEqual({ title: "cat src/a.ts", dir: null });
  });
});

describe("shortTitle", () => {
  const at = (cwd: string) => ({ cwd }) as AgentTask;
  it("drops the task's folder from paths", () => {
    expect(shortTitle(at("/repo/app"), "Read /repo/app/src/index.ts")).toBe("Read src/index.ts");
    expect(shortTitle(at("/repo/app/"), "Read /repo/app/a.ts and /repo/app/b.ts")).toBe("Read a.ts and b.ts");
    // A sibling folder that only starts with the same name stays as written.
    expect(shortTitle(at("/repo/app"), "Read /repo/app-icons/a.svg")).toBe("Read /repo/app-icons/a.svg");
    expect(shortTitle(at("/"), "Read /etc/hosts")).toBe("Read /etc/hosts");
  });
  it("matches Windows paths with either separator and any letter case (#7286)", () => {
    const task = at("C:\\work\\project");
    expect(shortTitle(task, "Read C:\\work\\project\\src\\index.ts")).toBe("Read src\\index.ts");
    expect(shortTitle(task, "Read c:/work/Project/src/index.ts")).toBe("Read src/index.ts");
    expect(shortTitle(at("D:/work/project"), "Edit d:\\work\\project\\a.ts")).toBe("Edit a.ts");
    expect(shortTitle(task, "Read C:\\work\\project2\\a.ts")).toBe("Read C:\\work\\project2\\a.ts");
  });
  it("treats a Windows cd into the task folder as no folder change", () => {
    expect(commandTitle(at("C:\\work\\project"), "cd c:/work/project && dir")).toEqual({ title: "dir", dir: null });
  });
  it("strips the session's own Claude worktree prefix and compacts nested Claude worktree paths", () => {
    expect(
      shortTitle(
        at("/repo/.claude/worktrees/agent-ae25bd8706bde6c50"),
        "Read .claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
      ),
    ).toBe("Read tests/test_web_x.py");
    expect(
      shortTitle(
        at("C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50"),
        "Read .claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py",
      ),
    ).toBe("Read tests\\test_web_x.py");
    expect(shortTitle(at("C:\\repo"), "Read .claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py")).toBe(
      "Read wt:agent-ae25bd87/tests/test_web_x.py",
    );
    expect(shortTitle(at("/repo"), "Read /repo/.claude/worktrees/fix-auth/src/a.ts")).toBe("Read wt:fix-auth/src/a.ts");
  });
});

describe("resolveToolPath", () => {
  it("resolves worktree paths without doubling the worktree prefix or mixing Windows separators", () => {
    const wtTask = {
      cwd: "/repo/.claude/worktrees/agent-ae25bd8706bde6c50",
      projectRoot: "/repo",
    } as AgentTask;
    expect(resolveToolPath(wtTask, ".claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py")).toBe(
      "/repo/.claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
    );
    expect(resolveToolPath(wtTask, "tests/test_web_x.py")).toBe(
      "/repo/.claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
    );
    expect(resolveToolPath(wtTask, ".claude/worktrees/other-wt/tests/b.py")).toBe(
      "/repo/.claude/worktrees/other-wt/tests/b.py",
    );
    // Legacy task with projectRoot: null still resolves sibling worktrees under the owning repo root.
    const legacyWtTask = {
      cwd: "/repo/.claude/worktrees/agent-ae25bd8706bde6c50",
      projectRoot: null,
    } as AgentTask;
    expect(resolveToolPath(legacyWtTask, ".claude/worktrees/other-wt/tests/b.py")).toBe(
      "/repo/.claude/worktrees/other-wt/tests/b.py",
    );
    // Non-worktree cwd (nested repo or cross-project import) resolves `.claude/worktrees/...` under cwd, not projectRoot.
    const nestedRepoTask = { cwd: "/workspace/api", projectRoot: "/workspace" } as AgentTask;
    expect(resolveToolPath(nestedRepoTask, ".claude/worktrees/agent-1/tests/foo.py")).toBe(
      "/workspace/api/.claude/worktrees/agent-1/tests/foo.py",
    );

    const winTask = { cwd: "C:\\repo", projectRoot: "C:\\repo" } as AgentTask;
    expect(resolveToolPath(winTask, ".claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py")).toBe(
      "C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py",
    );
    const winWtTask = {
      cwd: "C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50",
      projectRoot: "C:\\repo",
    } as AgentTask;
    expect(resolveToolPath(winWtTask, ".claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py")).toBe(
      "C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py",
    );
  });

  it("identifies external linked worktrees and read-only vs revertable worktree changes without flagging plain subfolders", () => {
    const extTask = {
      isolation: "local" as const,
      cwd: "/repo/.claude/worktrees/agent-ae25bd8706bde6c50",
      branch: "worktree-agent-ae25bd8706bde6c50",
      projectRoot: "/repo",
    };
    expect(isExternalWorktreeTask(extTask, "/repo")).toBe(true);
    // Pre-existing / branch-only changes carry `readOnly: true`; files edited by the task's own turns stay revertable.
    expect(isReadOnlyChange(extTask, { repo: null, readOnly: true }, "/repo")).toBe(true);
    expect(isReadOnlyChange(extTask, { repo: null }, "/repo")).toBe(false);
    expect(isReadOnlyChange(extTask, { repo: extTask.cwd }, "/repo")).toBe(false);
    expect(isReadOnlyChange(extTask, { repo: "/repo/.claude/worktrees/other-wt" }, "/repo")).toBe(true);
    expect(
      isExternalWorktreeTask(
        { isolation: "local", cwd: "/repo/packages/web", branch: null, projectRoot: "/repo" },
        "/repo",
      ),
    ).toBe(false);
    expect(
      isExternalWorktreeTask({ isolation: "local", cwd: "/repo", branch: "main", projectRoot: "/repo" }, "/repo"),
    ).toBe(false);

    const localTask = { isolation: "local" as const, cwd: "/repo", branch: null, projectRoot: "/repo" };
    expect(isReadOnlyChange(localTask, { repo: "/repo/.claude/worktrees/agent-ae25bd8706bde6c50" }, "/repo")).toBe(
      true,
    );
    expect(isReadOnlyChange(localTask, { repo: "/repo" }, "/repo")).toBe(false);
    expect(isReadOnlyChange(localTask, { repo: null }, "/repo")).toBe(false);

    // When the opened project root IS itself a `.claude/worktrees/<name>` checkout, its own subfolder
    // tasks and own repo changes are NOT treated as external read-only worktrees.
    const openedWtRoot = "/repo/.claude/worktrees/agent-ae25bd8706bde6c50";
    const subfolderInOpenedWt = {
      isolation: "local" as const,
      cwd: `${openedWtRoot}/packages/app`,
      branch: null,
      projectRoot: openedWtRoot,
    };
    expect(isExternalWorktreeTask(subfolderInOpenedWt, openedWtRoot)).toBe(false);
    expect(isReadOnlyChange(subfolderInOpenedWt, { repo: openedWtRoot }, openedWtRoot)).toBe(false);
    expect(
      isReadOnlyChange(
        {
          isolation: "local",
          cwd: `${openedWtRoot}/packages/app`,
          branch: null,
          projectRoot: `${openedWtRoot}/packages/app`,
        },
        { repo: openedWtRoot },
        `${openedWtRoot}/packages/app`,
      ),
    ).toBe(false);
    expect(isReadOnlyChange(subfolderInOpenedWt, { repo: "/repo/.claude/worktrees/other-wt" }, openedWtRoot)).toBe(
      true,
    );
  });
});
