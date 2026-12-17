import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentTask } from "@/bindings";
import { ContextMenuHost } from "@/ui";
import { AgentsPhone } from "./AgentsPhone";
import { AgentsView } from "./AgentsView";
import { taskMenu } from "./taskActions";
import { closePreview, useAgents } from "./store";
import { useFormFactor } from "@/platform/formFactor";

const agentSessionPreview = vi.fn();

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: (result: Promise<unknown>) => result,
    commands: {
      ...real.commands,
      agentSessionPreview: (...args: unknown[]) => agentSessionPreview(...args),
    },
  };
});

vi.mock("./SessionEditor", () => ({
  SessionEditor: () => <div data-testid="docked-session" />,
}));
vi.mock("./HomeEditor", () => ({
  HomeEditor: () => <div data-testid="home-editor" />,
}));

function task(id: string): AgentTask {
  return {
    id,
    title: `Task ${id}`,
    status: "ready",
    isolation: "local",
    provider: "codex",
    model: null,
    cwd: "/project",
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
  } as AgentTask;
}

let disposeNav: (() => void) | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  useFormFactor.setState({ formFactor: "phone", touch: true }, true);
  useAgents.setState({
    loaded: true,
    error: null,
    tasks: new Map([task("one")].map((t) => [t.id, t])),
    unread: new Set(),
    providers: [],
    organize: { groups: [], groupOf: {}, pinned: [] },
    organizeRoot: null,
    docked: null,
    homeOpen: false,
    previewTask: null,
    sessionLocation: "toolWindow",
  });
});
afterEach(() => {
  useFormFactor.setState({ formFactor: "desktop", touch: false }, true);
  disposeNav?.();
  disposeNav = undefined;
});

const preview = () => ({
  lines: [
    { role: "user", text: "fix the bug" },
    { role: "agent", text: "done" },
  ],
});

describe("SessionPreview", () => {
  it("renders the tail lines with role labels in the desktop popup", async () => {
    useFormFactor.setState({ formFactor: "desktop", touch: false }, true);
    agentSessionPreview.mockImplementation(async (task: string) => ({
      lines: [{ role: "user", text: `line of ${task}` }],
    }));
    render(<AgentsView />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const popup = await screen.findByTestId("session-preview");
    expect(agentSessionPreview).toHaveBeenCalledWith("one", 20);
    expect(popup).toHaveTextContent("line of one");
  });

  it("anchors the popup to the clicked row, not the last one", async () => {
    useFormFactor.setState({ formFactor: "desktop", touch: false }, true);
    useAgents.setState({
      tasks: new Map([task("one"), task("two")].map((t) => [t.id, t])),
    });
    agentSessionPreview.mockImplementation(async (task: string) => ({
      lines: [{ role: "user", text: `line of ${task}` }],
    }));
    render(<AgentsView />);
    const buttons = screen.getAllByRole("button", { name: "Preview" });
    fireEvent.click(buttons[1]!);
    const popup = await screen.findByTestId("session-preview");
    expect(popup).toHaveTextContent("line of two");
    expect(popup).not.toHaveTextContent("line of one");
  });

  it("shows the empty state when the session has no messages", async () => {
    useFormFactor.setState({ formFactor: "desktop", touch: false }, true);
    agentSessionPreview.mockResolvedValue({ lines: [] });
    render(<AgentsView />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByText("No messages in this session");
  });

  it("shows the error state when loading fails", async () => {
    useFormFactor.setState({ formFactor: "desktop", touch: false }, true);
    agentSessionPreview.mockRejectedValue(new Error("gone"));
    render(<AgentsView />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByText("Cannot load session preview");
  });

  it("opens the phone page from the long-press context menu", async () => {
    agentSessionPreview.mockResolvedValue(preview());
    render(
      <>
        <AgentsPhone />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: /Task one/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Preview" }));
    expect(useAgents.getState().previewTask).toBe("one");
    const page = await screen.findByTestId("session-preview");
    expect(page).toHaveTextContent("fix the bug");
    act(() => closePreview());
    expect(useAgents.getState().previewTask).toBeNull();
  });

  it("closes the desktop popup on Escape and can reopen it", async () => {
    useFormFactor.setState({ formFactor: "desktop", touch: false }, true);
    agentSessionPreview.mockResolvedValue(preview());
    render(<AgentsView />);
    const button = screen.getByRole("button", { name: "Preview" });
    fireEvent.click(button);
    await screen.findByTestId("session-preview");
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await waitFor(() => expect(screen.queryByTestId("session-preview")).toBeNull());
    fireEvent.click(button);
    await screen.findByTestId("session-preview");
  });

  it("leaves the preview action to the phone's own action list", () => {
    expect(taskMenu([task("one")]).some((item) => item.kind === "item" && item.id === "preview:open")).toBe(false);
  });
});
