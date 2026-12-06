import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTask, ProjectInfo } from "@/bindings";
import { getContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { EditorShownProvider } from "@/workbench/contributions";
import { HomeEditor } from "./HomeEditor";
import { SESSION_KIND, sessionKey } from "./model";
import { SessionEditor } from "./SessionEditor";
import { disconnect, useAgents } from "./store";

const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    agentProviders: () => ok([]),
    agentProbe: () => ok({ available: true, version: "1.0.0", detail: null }),
    agentEntries: () => ok([]),
    agentTaskChanges: () => ok({ uncommitted: [], commits: [] }),
    agentCommands: () => ok([]),
    agentHistory: () => ok([]),
    agentSchedules: () => ok([]),
    vcsBranchInfo: () => ok({ head: "main" }),
    vcsBranches: () => ok([]),
  },
}));

const taskOf = (overrides: Partial<AgentTask> = {}): AgentTask => ({
  id: "task-1",
  provider: "claude",
  title: "Fix focus",
  status: "ready",
  cwd: "/project",
  projectRoot: "/project",
  isolation: "local",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 1,
  updatedMs: 1,
  model: null,
  config: [],
  commands: [],
  usage: null,
  queue: [],
  ...overrides,
});

describe("Agent editor focus forwarding (#8319)", () => {
  const originalProject = useProject.getState().project;

  beforeEach(() => {
    disconnect();
    useProject.setState({
      project: {
        root: "/project",
        name: "project",
        workspace: false,
      } as unknown as ProjectInfo,
    });
  });

  afterEach(() => {
    disconnect();
    useProject.setState({ project: originalProject });
  });

  it("forwards [data-editor-focus] focus in a detached SessionEditor into the composer", () => {
    const task = taskOf();
    useAgents.setState({ loaded: true, tasks: new Map([[task.id, task]]) });

    const { container } = render(
      <EditorShownProvider value={true}>
        <div data-editor-focus="" tabIndex={-1}>
          <SessionEditor input={{ kind: SESSION_KIND, key: sessionKey(task.id), data: { task: task.id } }} />
        </div>
      </EditorShownProvider>,
    );

    const host = container.querySelector<HTMLElement>("[data-editor-focus]")!;
    const composer = container.querySelector<HTMLElement>(".cm-content")!;
    expect(composer).toBeTruthy();

    act(() => {
      host.focus();
    });

    expect(document.activeElement).toBe(composer);
    expect(getContext().agentSessionFocus).toBe(true);
  });

  it("moves focus from [data-editor-focus] to the composer once the task arrives", () => {
    useAgents.setState({ loaded: false, tasks: new Map() });

    const { container } = render(
      <EditorShownProvider value={true}>
        <div data-editor-focus="" tabIndex={-1}>
          <SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("task-1"), data: { task: "task-1" } }} />
        </div>
      </EditorShownProvider>,
    );

    const host = container.querySelector<HTMLElement>("[data-editor-focus]")!;
    act(() => {
      host.focus();
    });
    expect(document.activeElement).toBe(host);

    const task = taskOf();
    act(() => {
      useAgents.setState({ loaded: true, tasks: new Map([[task.id, task]]) });
    });

    const composer = container.querySelector<HTMLElement>(".cm-content")!;
    expect(document.activeElement).toBe(composer);
  });

  it("forwards [data-editor-focus] focus in HomeEditor into its composer", () => {
    const { container } = render(
      <EditorShownProvider value={true}>
        <div data-editor-focus="" tabIndex={-1}>
          <HomeEditor />
        </div>
      </EditorShownProvider>,
    );

    const host = container.querySelector<HTMLElement>("[data-editor-focus]")!;
    const composer = container.querySelector<HTMLElement>(".cm-content")!;
    expect(composer).toBeTruthy();

    act(() => {
      host.focus();
    });

    expect(document.activeElement).toBe(composer);
  });
});
