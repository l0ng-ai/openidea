import { act, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTask, ProjectInfo } from "@/bindings";
import { getContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { EditorShownProvider } from "@/workbench/contributions";
import { HomeEditor } from "./HomeEditor";
import { SESSION_KIND, sessionKey, type SubagentEntry } from "./model";
import { SessionEditor } from "./SessionEditor";
import { focusedSession, useForwardComposerFocus } from "./sessionFocus";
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

  it("restores focus after a subagent conversation and after the last focused row disappears", () => {
    const task = taskOf();
    const entry: SubagentEntry = {
      type: "subagent",
      id: "parser",
      title: "Reviewer",
      description: "Review the parser",
      status: "done",
      endedMs: 2,
      startedMs: 1,
      activity: null,
      prompt: null,
      reply: null,
      tools: 0,
      error: null,
      cancellable: false,
    };
    useAgents.setState({
      loaded: true,
      tasks: new Map([[task.id, task]]),
      entries: new Map([
        [task.id, [entry]],
        [task.id + "/" + entry.id, []],
      ]),
    });
    const { container } = render(
      <EditorShownProvider value={true}>
        <SessionEditor input={{ kind: SESSION_KIND, key: sessionKey(task.id), data: { task: task.id } }} />
      </EditorShownProvider>,
    );
    const input = () => container.querySelector<HTMLElement>("[data-agent-composer] .cm-content")!;
    act(() => input().focus());
    act(() => focusedSession()?.showFinishedSubagents?.());
    const row = () => container.querySelector<HTMLButtonElement>("[data-finished-subagent]")!;
    expect(row()).toHaveFocus();
    fireEvent.click(row());
    const back = container.querySelector<HTMLButtonElement>("[data-subagent-back]")!;
    expect(back).toHaveFocus();
    fireEvent.click(back);
    expect(row()).toHaveFocus();
    act(() => useAgents.setState({ entries: new Map([[task.id, [{ ...entry, status: "running", endedMs: null }]]]) }));
    expect(input()).toHaveFocus();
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

  it("focuses the composer when its tab is shown by a click on the tab header", () => {
    const task = taskOf();
    useAgents.setState({ loaded: true, tasks: new Map([[task.id, task]]) });
    const input = { kind: SESSION_KIND, key: sessionKey(task.id), data: { task: task.id } };
    const view = (shown: boolean) => (
      <>
        <button role="tab">Fix focus</button>
        <EditorShownProvider value={shown}>
          <div tabIndex={-1}>
            <SessionEditor input={input} />
          </div>
        </EditorShownProvider>
      </>
    );
    const { container, rerender, getByRole } = render(view(false));
    const tab = getByRole("tab");
    act(() => tab.focus());
    rerender(view(true));
    expect(document.activeElement).toBe(container.querySelector(".cm-content"));
  });

  it("leaves focus in another field when the tab is shown", () => {
    const task = taskOf();
    useAgents.setState({ loaded: true, tasks: new Map([[task.id, task]]) });
    const input = { kind: SESSION_KIND, key: sessionKey(task.id), data: { task: task.id } };
    const view = (shown: boolean) => (
      <>
        <input aria-label="search" />
        <EditorShownProvider value={shown}>
          <SessionEditor input={input} />
        </EditorShownProvider>
      </>
    );
    const { rerender, getByLabelText } = render(view(false));
    const field = getByLabelText("search");
    act(() => field.focus());
    rerender(view(true));
    expect(document.activeElement).toBe(field);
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

  /** A session view whose stream above the composer holds another CodeMirror view. */
  function StreamAndComposer() {
    const root = useRef<HTMLDivElement>(null);
    useForwardComposerFocus(root, true);
    return (
      <div data-editor-focus="" tabIndex={-1}>
        <div ref={root}>
          <p data-testid="reply">Reply text with a code block</p>
          <div className="cm-content" data-testid="stream-code" tabIndex={-1} />
          <div data-agent-composer="">
            <div className="cm-content" data-testid="composer" tabIndex={-1} />
          </div>
        </div>
      </div>
    );
  }

  it("forwards to the composer, not to a code view in the stream above it", () => {
    const { container, getByTestId } = render(<StreamAndComposer />);
    act(() => {
      container.querySelector<HTMLElement>("[data-editor-focus]")!.focus();
    });
    expect(document.activeElement).toBe(getByTestId("composer"));
  });

  it("leaves focus and the selection alone when a click in the stream focuses the wrapper", () => {
    const { container, getByTestId } = render(<StreamAndComposer />);
    const host = container.querySelector<HTMLElement>("[data-editor-focus]")!;
    const reply = getByTestId("reply");
    fireEvent.pointerDown(reply);
    act(() => {
      host.focus();
      document.getSelection()!.selectAllChildren(reply);
    });
    fireEvent.pointerUp(reply);
    expect(document.activeElement).toBe(host);
    expect(document.getSelection()!.toString()).toBe("Reply text with a code block");

    // A later programmatic focus is still forwarded.
    act(() => {
      getByTestId("stream-code").focus();
      host.focus();
    });
    expect(document.activeElement).toBe(getByTestId("composer"));
  });

  it("forwards again after a press that was released outside the window", () => {
    const { container, getByTestId } = render(<StreamAndComposer />);
    const host = container.querySelector<HTMLElement>("[data-editor-focus]")!;
    fireEvent.pointerDown(getByTestId("reply"));
    // The pointer leaves the window and is released there: no pointerup, only a blur.
    fireEvent.blur(window);
    act(() => {
      host.focus();
    });
    expect(document.activeElement).toBe(getByTestId("composer"));
  });
});
