import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentProvider, AgentTask } from "@/bindings";
import { createRef } from "react";

const agentCommands = vi.fn();
const agentPrompt = vi.fn();
const agentSwarmAvailable = vi.fn();
const agentSwarmMachines = vi.fn();
const agentUnqueue = vi.fn();
const agentMcpList = vi.fn();
const agentMcpDiscoverSources = vi.fn();
const agentSkillsList = vi.fn();
const agentMemoryList = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: vi.fn(() => true),
    commands: {
      ...real.commands,
      agentCommands: (provider: string, task: string | null) => agentCommands(provider, task),
      agentPrompt: (task: string, prompt: unknown, now: boolean) => agentPrompt(task, prompt, now),
      agentSwarmAvailable: () => agentSwarmAvailable(),
      agentSwarmMachines: () => agentSwarmMachines(),
      agentUnqueue: (task: string, queued: string) => agentUnqueue(task, queued),
      agentMcpList: () => agentMcpList(),
      agentMcpDiscoverSources: () => agentMcpDiscoverSources(),
      agentSkillsList: () => agentSkillsList(),
      agentMemoryList: () => agentMemoryList(),
    },
  };
});

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => {}),
  }),
}));

import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { emptyDraft } from "../composerModel";
import { typeIn } from "../composerTesting";
import { updateComposer, useAgents } from "../store";
import { resetSwarms } from "../swarm";
import { SessionComposer } from "./SessionComposer";

const claude: AgentProvider = {
  id: "claude",
  name: "Claude Code",
  command: "npx",
  installed: true,
  config: [],
  source: { kind: "builtin" },
  program: "claude",
  args: [],
  defaultProgram: "claude",
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: true,
  commandReadOnlyReason: null,
  env: {},
  commands: [],
};

function makeTask(patch: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "t1",
    title: "Refactor auth",
    provider: "claude",
    model: "claude-sonnet-4-6",
    cwd: "/repo",
    projectRoot: "/repo",
    isolation: "local",
    branch: null,
    base: null,
    baseCommit: null,
    status: "ready",
    error: null,
    createdMs: 1,
    updatedMs: 1,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    capabilities: { steer: true, images: true },
    resetsMs: null,
    retry: null,
    background: [],
    mcpOverrides: {},
    skillOverrides: {},
    memoryOverrides: null,
    stats: undefined,
    interrupted: null,
    unread: false,
    recoveryWindowMins: null,
    automation: null,
    batch: null,
    applied: false,
    promptSuggestions: [],
    swarm: null,
    remote: null,
    ...patch,
  };
}

function renderComposer(task: AgentTask) {
  useAgents.setState((s) => ({
    tasks: new Map(s.tasks).set(task.id, task),
  }));
  const focusRoot = createRef<HTMLDivElement>();
  return render(
    <div ref={focusRoot}>
      <SessionComposer
        task={task}
        focusRequest={0}
        focusRoot={focusRoot}
        entries={[]}
        changes={null}
        commits={[]}
        onOpenChanges={() => {}}
        onOpenSubagent={() => {}}
      />
    </div>,
  );
}

beforeEach(() => {
  resetSwarms();
  useProject.setState({ project: { root: "/repo", name: "repo", trusted: true, isGit: true } as never });
  useRemote.setState({ session: null });
  agentCommands.mockReset().mockResolvedValue({ status: "ok", data: [] });
  agentPrompt.mockReset().mockResolvedValue({ status: "ok", data: null });
  agentSwarmAvailable.mockReset().mockResolvedValue({ status: "ok", data: true });
  agentSwarmMachines.mockReset().mockResolvedValue({ status: "ok", data: [] });
  agentUnqueue.mockReset();
  for (const request of [agentMcpList, agentMcpDiscoverSources, agentSkillsList]) {
    request.mockReset().mockResolvedValue({ status: "ok", data: [] });
  }
  agentMemoryList.mockReset().mockResolvedValue({
    status: "ok",
    data: { entries: [], providers: [], workspaceTrusted: true },
  });
  useAgents.setState({
    providers: [claude],
    tasks: new Map(),
    composers: new Map(),
    queuedEdits: new Map(),
  });
  updateComposer("t1", emptyDraft());
});

describe("mid-conversation Swarm in SessionComposer", () => {
  it("toggles Swarm from the Add menu and sends swarm: true", async () => {
    const task = makeTask();
    renderComposer(task);

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Swarm" }));

    const chip = await screen.findByRole("button", { name: "Swarm" });
    expect(chip).toHaveAttribute("aria-pressed", "true");

    typeIn(screen.getByRole("textbox"), "Split the remaining work across backend and UI");
    const submit = await screen.findByRole("button", { name: "Start Swarm" });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() => expect(agentPrompt).toHaveBeenCalledTimes(1));
    expect(agentPrompt).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({
        text: "Split the remaining work across backend and UI",
        swarm: true,
      }),
      false,
    );
  });

  it("activates Swarm with /swarm, requires task text, and strips the command on send", async () => {
    const task = makeTask();
    renderComposer(task);
    const box = screen.getByRole("textbox");

    typeIn(box, "/swarm");
    expect(await screen.findByRole("button", { name: "Swarm" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Start Swarm" })).toBeDisabled();

    typeIn(box, "/swarm implement both API and tests");
    const submit = screen.getByRole("button", { name: "Start Swarm" });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() => expect(agentPrompt).toHaveBeenCalledTimes(1));
    expect(agentPrompt).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({
        text: "implement both API and tests",
        swarm: true,
      }),
      false,
    );
  });

  it("clears both the toggle and leading /swarm when clicking the Swarm chip", async () => {
    const task = makeTask();
    renderComposer(task);
    typeIn(screen.getByRole("textbox"), "/swarm parallelize tests");
    const chip = await screen.findByRole("button", { name: "Swarm" });
    fireEvent.click(chip);

    await waitFor(() => expect(screen.queryByRole("button", { name: "Swarm" })).not.toBeInTheDocument());
    expect(useAgents.getState().composers.get("t1")?.text).toBe("parallelize tests");
    expect(useAgents.getState().composers.get("t1")?.swarm).toBeUndefined();
  });

  it("hides Swarm in Add menu when the task is already in a swarm", async () => {
    const task = makeTask({ swarm: { swarmId: "s1", member: "coordinator" } });
    renderComposer(task);

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    await screen.findByRole("menuitem", { name: "MCP Servers…" });
    expect(screen.queryByRole("menuitemcheckbox", { name: "Swarm" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Swarm" })).not.toBeInTheDocument();
  });

  it("shows Swarm prefix on queued swarm prompts and restores the toggle on edit", async () => {
    const queued = {
      id: "q1",
      prompt: { text: "split it up", files: [], images: [], swarm: true },
    };
    const task = makeTask({ status: "running", queue: [queued] });
    agentUnqueue.mockResolvedValue({ status: "ok", data: queued });
    renderComposer(task);

    expect(screen.getByText(/Swarm ·/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Swarm" })).toHaveAttribute("aria-pressed", "true"));
    expect(useAgents.getState().composers.get("t1")?.swarm).toBe(true);
    expect(useAgents.getState().composers.get("t1")?.text).toBe("split it up");
  });
});
