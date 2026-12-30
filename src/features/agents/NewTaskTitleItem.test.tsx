import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { AgentProvider } from "@/bindings";
import { registerActions } from "@/platform/actions";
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
    useProject.setState({ settings: null });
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

  it("is hidden when AI features are off globally or by the project's .noai marker", () => {
    const first = render(<NewTaskTitleItem />);
    expect(screen.getByRole("button", { name: "New Task" })).toBeInTheDocument();
    first.unmount();

    useProject.setState({ settings: { ai: { enabled: false } } as never });
    const off = render(<NewTaskTitleItem />);
    expect(off.container).toBeEmptyDOMElement();
    off.unmount();

    useProject.setState({ settings: { ai: { enabled: true } } as never });
    useAiPolicy.setState({ projectNoai: true });
    const blocked = render(<NewTaskTitleItem />);
    expect(blocked.container).toBeEmptyDOMElement();
  });
});
