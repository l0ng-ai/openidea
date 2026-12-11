import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { AgentEntry } from "@/bindings";
import type { RowTask } from "./shared";
import { Entry } from "./messages";

const base = {
  index: 0,
  task: {
    id: "t1",
    provider: "jcode",
    base: "jcode",
    cwd: "/repo",
    branch: null,
    error: null,
    isolation: "local" as const,
    status: "ready" as const,
  } satisfies RowTask,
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

const notice = (severity: string): AgentEntry => ({
  type: "notice",
  title: "Memory injected",
  description: "3 relevant memories injected into context (2100 chars, 42ms old)",
  severity,
});

it("renders a notice as a muted status row with its title, description and severity", () => {
  render(<Entry {...base} entry={notice("info")} />);
  expect(screen.getByRole("status")).toHaveTextContent("Memory injected");
  expect(screen.getByRole("status")).toHaveTextContent("3 relevant memories injected into context");
  expect(screen.getByLabelText("Agent notice: information")).toBeInTheDocument();
});

it("keeps the info styling when the severity is unknown", () => {
  render(<Entry {...base} entry={notice("verbose")} />);
  expect(screen.getByLabelText("Agent notice: information")).toBeInTheDocument();
});

it("labels warning and error severities", () => {
  const { unmount } = render(<Entry {...base} entry={notice("warning")} />);
  expect(screen.getByLabelText("Agent notice: warning")).toBeInTheDocument();
  unmount();
  render(<Entry {...base} entry={notice("error")} />);
  expect(screen.getByLabelText("Agent notice: error")).toBeInTheDocument();
});
