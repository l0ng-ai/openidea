import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { AgentProvider } from "@/bindings";
import { onActionExecuted, registerActions } from "@/platform/actions";
import { useAiPolicy } from "@/platform/aiPolicy";
import { useProject } from "@/platform/project";
import { NewTaskTitleItem } from "./NewTaskTitleItem";
import { useAgents } from "./store";

const store = vi.hoisted(() => ({ openHome: vi.fn() }));
vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  openHome: store.openHome,
}));

const provider = (id: string, name: string, installed = true) => ({ id, name, installed }) as AgentProvider;

describe("NewTaskTitleItem", () => {
  afterEach(() => {
    vi.clearAllMocks();
    useAiPolicy.setState({ projectNoai: false });
  });

  it("starts a task with the selected agent, or picks another one from the menu", () => {
    const newTask = vi.fn();
    const dispose = registerActions([{ id: "agents.newTask", title: "New Agent Task", run: newTask }]);
    useAgents.setState((s) => ({
      providers: [provider("claude", "Claude Code"), provider("codex", "Codex"), provider("gemini", "Gemini", false)],
      draft: { ...s.draft, provider: "claude" },
    }));
    render(<NewTaskTitleItem />);

    const main = screen.getByRole("button", { name: "New Task" });
    expect(main).toHaveAttribute("data-tooltip", "New Agent Task with Claude Code");
    fireEvent.click(main);
    expect(newTask).toHaveBeenCalledOnce();

    const chooser = screen.getByRole("button", { name: "Choose Agent" });
    expect(chooser.querySelector("svg")).toHaveAttribute("width", "16");
    fireEvent.click(chooser);
    expect(screen.queryByText("Gemini")).toBeNull();
    fireEvent.click(screen.getByText("Codex"));
    expect(useAgents.getState().draft.provider).toBe("codex");
    expect(store.openHome).toHaveBeenCalledOnce();
    dispose();
  });

  it("is hidden by the project's .noai marker", () => {
    const first = render(<NewTaskTitleItem />);
    expect(screen.getByRole("button", { name: "New Task" })).toBeInTheDocument();
    first.unmount();

    useAiPolicy.setState({ projectNoai: true });
    const blocked = render(<NewTaskTitleItem />);
    expect(blocked.container).toBeEmptyDOMElement();
  });

  it("reports New Task as a toolbar click", () => {
    const listener = vi.fn();
    const dispose = registerActions([{ id: "agents.newTask", title: "New Agent Task", run: () => {} }]);
    const unsubscribe = onActionExecuted(listener);
    try {
      render(<NewTaskTitleItem />);
      fireEvent.click(screen.getByRole("button", { name: "New Task" }));
      expect(listener.mock.calls).toEqual([["agents.newTask", undefined, "toolbar"]]);
    } finally {
      unsubscribe();
      dispose();
    }
  });

  it("falls back to the first installed agent when the draft's provider is missing", () => {
    useAgents.setState((s) => ({
      providers: [provider("claude", "Claude Code", false), provider("codex", "Codex"), provider("gemini", "Gemini")],
      draft: { ...s.draft, provider: "uninstalled" },
    }));
    render(<NewTaskTitleItem />);

    expect(screen.getByRole("button", { name: "New Task" })).toHaveAttribute(
      "data-tooltip",
      "New Agent Task with Codex",
    );
  });

  it("an explicit chevron pick beats the settings pin", () => {
    const dispose = registerActions([{ id: "agents.newTask", title: "New Agent Task", run: vi.fn() }]);
    useProject.setState({ settings: { agents: { defaultAgent: "claude" } } as never });
    useAgents.setState((s) => ({
      providers: [provider("claude", "Claude Code"), provider("codex", "Codex")],
      draft: { ...s.draft, provider: "claude" },
    }));
    render(<NewTaskTitleItem />);

    fireEvent.click(screen.getByRole("button", { name: "Choose Agent" }));
    fireEvent.click(screen.getByText("Codex"));
    // The user's pick persists as last-used; only the next startNewTask re-applies the pin.
    expect(useAgents.getState().draft.provider).toBe("codex");
    dispose();
  });
});
