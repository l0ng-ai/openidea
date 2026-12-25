import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AgentTask } from "@/bindings";
import styles from "../Session.module.css";
import { useAgents } from "../store";
import type { SubagentEntry } from "../model";
import { WorkingSubagents } from "./toolEntries";

const running: SubagentEntry = {
  type: "subagent",
  id: "agent-1",
  title: "Explorer",
  description: null,
  status: "running",
  error: null,
  prompt: null,
  reply: null,
  tools: 0,
  activity: null,
  startedMs: null,
  endedMs: null,
  cancellable: false,
};

afterEach(() => {
  vi.useRealTimers();
});

describe("WorkingSubagents", () => {
  it("distinguishes tasks of the same type and shows their full descriptions in tooltips", () => {
    const description = "Trace how a remote session restores its workspace after reconnecting";
    const entries = [
      { ...running, description, activity: "Reading session state" },
      { ...running, id: "agent-2", description: "Inspect startup" },
    ];
    render(<WorkingSubagents taskId={task.id} entries={entries} onOpen={vi.fn()} />);

    const restore = screen.getByRole("button", { name: new RegExp(description + "\\s*Explorer$") });
    const startup = screen.getByRole("button", { name: /Inspect startup\s*Explorer$/ });
    expect(restore).toHaveAccessibleName(new RegExp(description + "\\s*Explorer$"));
    expect(startup).toHaveAccessibleName(/Inspect startup\s*Explorer$/);
    expect(restore).toHaveAttribute("title", description + "\nReading session state");
    expect(startup).toHaveAttribute("title", "Inspect startup");
  });

  it.each([
    { title: "Explorer", description: null, activity: "Reading files", label: "Explorer" },
    { title: "Explorer", description: "Explorer", activity: null, label: "Explorer" },
    { title: null, description: null, activity: null, label: "Subagent" },
  ])(
    "shows a single label for title=$title and description=$description",
    ({ title, description, activity, label }) => {
      render(
        <WorkingSubagents taskId={task.id} entries={[{ ...running, title, description, activity }]} onOpen={vi.fn()} />,
      );

      const chip = screen.getAllByRole("button")[0]!;
      expect(chip.textContent).toBe(label);
      expect(chip.getAttribute("title")).toBe(description ?? activity);
    },
  );

  it("shows the model and elapsed time on the chip and opens its details without opening the task", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00Z"));
    const onOpen = vi.fn();
    const subagent: SubagentEntry = {
      ...running,
      description: "Explore the parser",
      model: "claude-sonnet-5-5",
      context: { used: 50_000, size: 200_000 },
      tools: 3,
      activity: "Read lib.rs",
      startedMs: Date.now() - 134_000,
    };
    render(<WorkingSubagents taskId={task.id} entries={[subagent]} onOpen={onOpen} />);

    const details = screen.getByRole("button", { name: "Subagent Info for Explore the parser" });
    expect(details).toHaveTextContent("Sonnet 5.5 · 2m 14s");
    fireEvent.click(details);
    const dialog = within(screen.getByRole("dialog", { name: "Subagent Info" }));
    expect(dialog.getByText("Sonnet 5.5")).toBeInTheDocument();
    expect(dialog.getByText("50k / 200k tokens")).toBeInTheDocument();
    expect(dialog.getByText("25%")).toBeInTheDocument();
    expect(dialog.getByText("2m 14s")).toBeInTheDocument();
    expect(dialog.getByText("Tool calls")).toBeInTheDocument();
    expect(dialog.getByText("3")).toBeInTheDocument();
    expect(dialog.getByText("Current activity")).toBeInTheDocument();
    expect(dialog.getByText("Read lib.rs")).toBeInTheDocument();
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Explore the parser\s*Explorer$/ }));
    expect(onOpen).toHaveBeenCalledWith("agent-1");
  });

  it("opens the details from the keyboard and returns focus to its button on Escape", async () => {
    const user = userEvent.setup();
    render(
      <WorkingSubagents
        taskId={task.id}
        entries={[{ ...running, description: "Inspect startup", model: "claude-haiku-5-5", startedMs: Date.now() }]}
        onOpen={vi.fn()}
      />,
    );

    const details = screen.getByRole("button", { name: "Subagent Info for Inspect startup" });
    details.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Subagent Info" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Subagent Info" })).toBeNull();
    expect(details).toHaveFocus();
  });

  it("shows only a token count when the model's context window is unknown", () => {
    render(
      <WorkingSubagents
        taskId={task.id}
        entries={[
          { ...running, description: "Inspect", model: "claude-haiku-5-5", context: { used: 23_715, size: null } },
        ]}
        onOpen={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Subagent Info for Inspect" }));
    const dialog = within(screen.getByRole("dialog", { name: "Subagent Info" }));
    expect(dialog.getByText("23.7k tokens")).toBeInTheDocument();
    expect(dialog.queryByText(/%$/)).toBeNull();
  });

  it("leaves out values the agent does not report", () => {
    render(
      <WorkingSubagents
        taskId={task.id}
        entries={[{ ...running, model: null, context: null, activity: null, startedMs: null }]}
        onOpen={vi.fn()}
      />,
    );

    const details = screen.getByRole("button", { name: "Subagent Info for Explorer" });
    expect(details.textContent).toBe("");
    fireEvent.click(details);
    const dialog = within(screen.getByRole("dialog", { name: "Subagent Info" }));
    expect(dialog.queryByText("Context Window")).toBeNull();
    expect(dialog.queryByText("Elapsed")).toBeNull();
    expect(dialog.queryByText("Current activity")).toBeNull();
    expect(dialog.getByText("Tool calls")).toBeInTheDocument();
    expect(dialog.getByText("0")).toBeInTheDocument();
  });
});

const task: AgentTask = {
  id: "chip-focus",
  title: "Chip focus task",
  provider: "codex",
  status: "running",
  isolation: "local",
  model: null,
  cwd: "/dev/acme-api",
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
};
const other = { ...running, id: "agent-2", title: "Reviewer" };

function renderSession({ second = false, input = true } = {}) {
  useAgents.setState({ tasks: new Map([[task.id, task]]) });
  const props = { taskId: task.id, onOpen: vi.fn() };
  const session = (status: SubagentEntry["status"]) => (
    <>
      <button type="button">Outside</button>
      <div className={styles.composerArea}>
        <WorkingSubagents
          {...props}
          entries={[{ ...running, description: "Inspect startup", status }, ...(second ? [other] : [])]}
        />
        {input && (
          <div data-agent-composer>
            <input className="cm-content" />
          </div>
        )}
      </div>
    </>
  );
  const { rerender, unmount } = render(session("running"));
  const details = screen.getByRole("button", { name: "Subagent Info for Inspect startup" });
  return {
    details,
    unmount,
    async finish() {
      rerender(session("done"));
      expect(details).not.toBeInTheDocument();
      await Promise.resolve();
    },
  };
}

describe("focus when a subagent finishes", () => {
  afterEach(() => {
    useAgents.setState({ tasks: new Map() });
  });

  it.each(["popup", "info button", "description button"])(
    "returns focus from the %s to the composer",
    async (source) => {
      const { details, finish } = renderSession();
      const button =
        source === "description button" ? screen.getByRole("button", { name: /Inspect startup\s*Explorer$/ }) : details;
      button.focus();
      if (source === "popup") {
        fireEvent.click(details);
        expect(screen.getByRole("dialog", { name: "Subagent Info" })).toHaveFocus();
      } else {
        expect(button).toHaveFocus();
      }
      await finish();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("textbox")).toHaveFocus();
    },
  );

  it("returns focus to the composer while another chip remains", async () => {
    const { details, finish } = renderSession({ second: true });
    details.focus();
    await finish();
    expect(screen.getByRole("button", { name: "Subagent Info for Reviewer" })).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveFocus();
  });

  it.each([
    ["another chip", () => screen.getByRole("button", { name: "Subagent Info for Reviewer" })],
    ["the composer", () => screen.getByRole("textbox")],
    ["an outside button", () => screen.getByRole("button", { name: "Outside" })],
    ["the body", () => document.body],
  ] as const)("leaves focus on %s", async (target, locate) => {
    const { finish } = renderSession({ second: target === "another chip" });
    const element = locate();
    element.focus();
    expect(element).toHaveFocus();
    await finish();
    expect(element).toHaveFocus();
  });

  it("skips the composer when the task is archived as the chip disappears", async () => {
    const { details, finish } = renderSession();
    details.focus();
    useAgents.setState({ tasks: new Map([[task.id, { ...task, status: "archived" }]]) });
    await finish();
    expect(screen.getByRole("textbox")).not.toHaveFocus();
  });

  it("leaves focus on the body when the input is missing", async () => {
    const { details, finish } = renderSession({ input: false });
    details.focus();
    await finish();
    expect(document.body).toHaveFocus();
  });

  it("does not focus the detached input when the whole composer unmounts", async () => {
    const { details, unmount } = renderSession();
    const focus = vi.spyOn(screen.getByRole("textbox"), "focus");
    details.focus();
    unmount();
    await Promise.resolve();
    expect(focus).not.toHaveBeenCalled();
  });
});
