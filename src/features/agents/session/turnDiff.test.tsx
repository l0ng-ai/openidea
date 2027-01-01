import { render, screen } from "@testing-library/react";
import { fireEvent } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { AgentEntry } from "@/bindings";
import { setChangesOptions, useChangesOptions } from "../changesOptions";
import { changesKey } from "../model";
import type { RowTask } from "./shared";
import { Entry } from "./messages";

const { openInput } = vi.hoisted(() => ({ openInput: vi.fn() }));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  editorService: () => ({ openInput }),
}));

const task: RowTask = {
  id: "t1",
  provider: "jcode",
  base: "jcode",
  cwd: "/repo",
  branch: null,
  error: null,
  isolation: "local",
  status: "ready",
} as const;

const base = {
  index: 0,
  task,
  turn: 0,
  turnCount: 1,
  reply: undefined,
  time: undefined,
  thoughtMs: null,
  working: false,
  drafts: { current: new Map() },
  onOpenSubagent: () => {},
  onDiagramDrawn: () => {},
} as const;

const user = (extra: Partial<Extract<AgentEntry, { type: "user" }>>): AgentEntry => ({
  type: "user",
  text: "fix it",
  attachments: [],
  steered: false,
  ...extra,
});

beforeEach(() => {
  openInput.mockReset();
  localStorage.removeItem("openidea.agents.changesView.v1");
  setChangesOptions({ scope: "task" });
});

it("renders the turn's diff counts under a finished turn", () => {
  render(
    <Entry {...base} entry={user({ sentMs: 1000, doneMs: 5000, turnSummary: { files: 3, added: 12, removed: 4 } })} />,
  );
  const row = screen.getByRole("button", { name: "Open the changes of the last turn" });
  expect(row).toBeEnabled();
  expect(row).toHaveTextContent("3 files changed");
  expect(row).toHaveTextContent("+12");
  expect(row).toHaveTextContent("−4");
});

it("has no row without a summary or while the turn runs", () => {
  const { unmount } = render(<Entry {...base} entry={user({ sentMs: 1000, doneMs: 5000, turnSummary: null })} />);
  expect(screen.queryByRole("button", { name: "Open the changes of the last turn" })).toBeNull();
  unmount();
  render(
    <Entry {...base} entry={user({ sentMs: 1000, doneMs: null, turnSummary: { files: 1, added: 2, removed: 0 } })} />,
  );
  expect(screen.queryByRole("button", { name: "Open the changes of the last turn" })).toBeNull();
});

it("clicking the row opens the Changes tab on the last turn's scope", () => {
  render(
    <Entry {...base} entry={user({ sentMs: 1000, doneMs: 5000, turnSummary: { files: 2, added: 5, removed: 1 } })} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Open the changes of the last turn" }));
  expect(useChangesOptions.getState().scope).toBe("turn");
  expect(openInput).toHaveBeenCalledExactlyOnceWith(
    { kind: "agent-changes", key: changesKey("t1"), data: { task: "t1" } },
    { focus: true },
  );
});

it("an earlier turn's row shows its counts but is not actionable", () => {
  render(
    <Entry
      {...base}
      turn={0}
      turnCount={2}
      entry={user({ sentMs: 1000, doneMs: 5000, turnSummary: { files: 2, added: 5, removed: 1 } })}
    />,
  );
  const row = screen.getByText("2 files changed").closest("button");
  expect(row).toBeDisabled();
  fireEvent.click(row!);
  expect(openInput).not.toHaveBeenCalled();
  expect(useChangesOptions.getState().scope).toBe("task");
});
