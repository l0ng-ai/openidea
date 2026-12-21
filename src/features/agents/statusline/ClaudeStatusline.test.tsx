import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentTask } from "@/bindings";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { TOOLTIP_DELAY, TooltipHost } from "@/ui/Tooltip";
import { SessionComposer } from "../session/SessionComposer";

const name = "Claude Code status line";
const label = "<b>x</b>" + "a".repeat(192);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(commands, "agentStatusline").mockResolvedValue({
    status: "ok",
    data: { text: "\x1b[32m" + label + "overflow\x1b[0m", refreshIntervalSeconds: null },
  });
  enable(true);
});

function enable(on: boolean) {
  const settings = { agents: { showClaudeStatusLine: on } };
  useProject.setState({ project: { root: "/repo", name: "repo", isGit: true, trusted: true, settings }, settings });
}

afterEach(() => {
  cleanup();
  useProject.setState({ project: null, settings: null });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function session(provider: string) {
  const task: AgentTask = {
    id: provider,
    provider,
    title: "Task",
    model: null,
    status: "ready",
    isolation: "local",
    cwd: "/repo",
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
  return render(
    <>
      <TooltipHost />
      <SessionComposer
        task={task}
        focusRequest={0}
        focusRoot={createRef<HTMLDivElement>()}
        entries={[]}
        changes={null}
        commits={[]}
        onOpenChanges={() => {}}
        onOpenSubagent={() => {}}
      />
    </>,
  );
}

it.each(["claude", "claude-acp"])(
  "shows an accessible, non-interactive %s line below the controls",
  async (provider) => {
    session(provider);
    expect(screen.queryByRole("group", { name })).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const line = screen.getByRole("group", { name });
    expect(line.parentElement).toHaveAttribute("data-agent-composer");
    expect(line.previousElementSibling?.querySelector("[data-composer-toolbar]")).toBeInTheDocument();
    expect(line.tabIndex).toBe(-1);
    expect(line).not.toHaveAttribute("aria-live");
    expect(line).not.toHaveAttribute("title");
    expect(line.textContent).toBe(label);
    expect(line.querySelector("b")).toBeNull();
    expect(line.querySelector("span")?.style.color).toBe("var(--ansi-green)");

    fireEvent.pointerOver(line);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOOLTIP_DELAY);
    });
    expect(screen.getByRole("tooltip").textContent).toBe(label);
  },
);

it("shows nothing and runs nothing while the setting is off", async () => {
  enable(false);
  session("claude");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(screen.queryByRole("group", { name })).toBeNull();
  expect(commands.agentStatusline).not.toHaveBeenCalled();
});

it("leaves the Codex composer without a status line", async () => {
  session("codex");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.queryByRole("group", { name })).toBeNull();
  expect(commands.agentStatusline).not.toHaveBeenCalled();
});
