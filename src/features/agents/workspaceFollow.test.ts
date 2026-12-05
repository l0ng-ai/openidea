import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { AgentTask } from "@/bindings";
import { useProjectViewRoots } from "@/workbench/contributions";

const api = vi.hoisted(() => ({
  editor: vi.fn(),
  editorChange: undefined as ((input: unknown) => void) | undefined,
  follow: vi.fn().mockResolvedValue(true),
  unfollow: vi.fn().mockResolvedValue(true),
  reveal: vi.fn().mockResolvedValue(true),
  selectRepo: vi.fn().mockResolvedValue(true),
  notify: vi.fn(),
  settingsSet: vi.fn(),
  openExternalLog: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsOpenExternalLog: async () => api.openExternalLog(),
      settingsSet: async () => api.settingsSet(),
    },
  };
});
vi.mock("@/platform/actions", async (original) => {
  const real = await original<typeof import("@/platform/actions")>();
  return {
    ...real,
    executeAction: (id: string, arg?: unknown) => {
      if (id === "vcs.followExternalRoot") return api.follow(arg);
      if (id === "vcs.unfollowExternalRoot") return api.unfollow(arg);
      if (id === "vcs.selectRepo") return api.selectRepo(arg);
      if (id === "project.reveal") return api.reveal(arg);
      return real.executeAction(id, arg);
    },
  };
});
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({
    activeInput: () => api.editor(),
    onActiveInputChange: (fn: (input: unknown) => void) => {
      api.editorChange = fn;
      return () => {
        api.editorChange = undefined;
      };
    },
  }),
  notifications: () => ({ notify: api.notify }),
}));

import { activateWorkspaceFollow } from "./workspaceFollow";
import { useAgents } from "./store";
import { SESSION_KIND } from "./model";

const task = (id: string, cwd: string, isolation: "worktree" | "local" = "worktree"): AgentTask => ({
  id,
  title: `Task ${id}`,
  provider: "codex",
  status: "ready",
  isolation,
  model: null,
  cwd,
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [],
  usage: null,
  queue: [],
});

const sessionInput = (id: string) => ({
  kind: SESSION_KIND,
  key: `agent-session:${id}`,
  data: { task: id },
});
const wait = () => new Promise((resolve) => setTimeout(resolve, 0));

// The vcs feature's contract that the follow/unfollow mocks emulate: the first follow of a
// chain saves the current repo, the last unfollow restores it.
let following = false;
let currentRepo = "/project";
let savedRepo: string | null | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  following = false;
  currentRepo = "/project";
  savedRepo = undefined;
  api.follow.mockImplementation(async (root: string) => {
    if (!following) {
      following = true;
      if (savedRepo === undefined) savedRepo = currentRepo;
    }
    currentRepo = root;
  });
  api.unfollow.mockImplementation(async (arg: unknown) => {
    following = false;
    const restore = !(arg instanceof Object && (arg as { restore?: unknown }).restore === false);
    if (!restore) return;
    const saved = savedRepo;
    savedRepo = undefined;
    if (saved) {
      currentRepo = saved;
      api.selectRepo(saved);
    }
  });
  api.reveal.mockResolvedValue(true);
  api.selectRepo.mockResolvedValue(true);
  api.settingsSet.mockResolvedValue({
    agents: { navigation: { click: "window", followWorktree: false } },
  });
  api.openExternalLog.mockResolvedValue({ status: "ok", data: "/wt" });
  useProject.setState({
    project: { root: "/project" } as never,
    settings: { agents: { navigation: { click: "window" } } } as never,
  });
  useAgents.setState({ tasks: new Map() });
  useProjectViewRoots.setState({ roots: new Map() });
});

const activate = () => {
  const dispose = activateWorkspaceFollow();
  return () => {
    dispose();
    return wait();
  };
};

describe("workspace follow", () => {
  it("follows the active session's worktree task outside the project", async () => {
    useAgents.setState({ tasks: new Map([["t1", task("t1", "/wt")]]) });
    const dispose = activate();
    api.editor.mockReturnValue(sessionInput("t1"));
    api.editorChange?.(api.editor());
    await wait();
    expect(useProjectViewRoots.getState().roots.get("agents.worktree:t1")?.path).toBe("/wt");
    expect(api.reveal).toHaveBeenCalledWith("/wt");
    expect(api.follow).toHaveBeenCalledWith("/wt");
    expect(api.notify).toHaveBeenCalled();
    dispose();
    expect(useProjectViewRoots.getState().roots.has("agents.worktree:t1")).toBe(false);
    expect(api.unfollow).toHaveBeenCalledWith("/wt");
  });

  it("does not follow a local-checkout task", async () => {
    useAgents.setState({
      tasks: new Map([["t1", task("t1", "/project", "local")]]),
    });
    const dispose = activate();
    api.editor.mockReturnValue(sessionInput("t1"));
    api.editorChange?.(api.editor());
    await wait();
    expect(api.follow).not.toHaveBeenCalled();
    expect(api.notify).not.toHaveBeenCalled();
    dispose();
  });

  it("does not follow when the setting is off, and cleans up when it turns off", async () => {
    useProject.setState({
      project: { root: "/project" } as never,
      settings: {
        agents: { navigation: { click: "window", followWorktree: false } },
      } as never,
    });
    useAgents.setState({ tasks: new Map([["t1", task("t1", "/wt")]]) });
    const dispose = activate();
    api.editor.mockReturnValue(sessionInput("t1"));
    api.editorChange?.(api.editor());
    await wait();
    expect(api.follow).not.toHaveBeenCalled();
    useProject.setState({
      settings: { agents: { navigation: { click: "window" } } } as never,
    });
    api.editorChange?.(api.editor());
    await wait();
    expect(api.follow).toHaveBeenCalledWith("/wt");
    useProject.setState({
      settings: {
        agents: { navigation: { click: "window", followWorktree: false } },
      } as never,
    });
    await wait();
    expect(api.unfollow).toHaveBeenCalledWith("/wt");
    expect(useProjectViewRoots.getState().roots.has("agents.worktree:t1")).toBe(false);
    dispose();
  });

  it("cleans up when the followed task disappears", async () => {
    useAgents.setState({ tasks: new Map([["t1", task("t1", "/wt")]]) });
    const dispose = activate();
    api.editor.mockReturnValue(sessionInput("t1"));
    api.editorChange?.(api.editor());
    await wait();
    expect(api.follow).toHaveBeenCalledWith("/wt");
    useAgents.setState({ tasks: new Map() });
    await wait();
    expect(useProjectViewRoots.getState().roots.has("agents.worktree:t1")).toBe(false);
    expect(api.unfollow).toHaveBeenCalledWith("/wt");
    dispose();
  });

  it("restores the original repository selection, not a previous worktree", async () => {
    useAgents.setState({
      tasks: new Map([
        ["t1", task("t1", "/wt1")],
        ["t2", task("t2", "/wt2")],
      ]),
    });
    const dispose = activate();
    api.editor.mockReturnValue(sessionInput("t1"));
    api.editorChange?.(api.editor());
    await wait();
    // The worktree switch goes through follow/unfollow: only the final unfollow restores.
    api.editor.mockReturnValue(sessionInput("t2"));
    api.editorChange?.(api.editor());
    await wait();
    // Switching between worktrees must not restore anything yet.
    expect(api.selectRepo).not.toHaveBeenCalled();
    api.editor.mockReturnValue(null);
    api.editorChange?.(null);
    await wait();
    expect(api.selectRepo).toHaveBeenCalledWith("/project");
    expect(api.selectRepo).not.toHaveBeenCalledWith("/wt1");
    dispose();
  });

  it("notifies exactly once across two follows in the same window", async () => {
    useAgents.setState({
      tasks: new Map([
        ["t1", task("t1", "/wt1")],
        ["t2", task("t2", "/wt2")],
      ]),
    });
    const dispose = activate();
    api.editor.mockReturnValue(sessionInput("t1"));
    api.editorChange?.(api.editor());
    await wait();
    api.editor.mockReturnValue(sessionInput("t2"));
    api.editorChange?.(api.editor());
    await wait();
    expect(api.notify).toHaveBeenCalledTimes(1);
    dispose();
  });
});
