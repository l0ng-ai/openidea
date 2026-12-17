import type { AgentTask } from "@/bindings";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import type { EditorInput } from "@/workbench/contributions";
import { useAgents } from "./store";
import { PlanTab } from "./PlanTab";

const backend = vi.hoisted(() => ({
  readText: vi.fn(async (_path: string) => ({ status: "ok" as const, data: "# Disk Plan\n\nFrom disk." })),
  openFile: vi.fn(async () => {}),
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      fsReadText: backend.readText,
    },
  };
});

const task: AgentTask = {
  id: "t1",
  title: "Plan task",
  provider: "qodercn",
  status: "ready",
  isolation: "local",
  model: null,
  cwd: "/repo",
  projectRoot: "/repo",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 1,
  updatedMs: 2,
  config: [],
  commands: [],
  usage: null,
  queue: [],
};

const input = (data: Record<string, unknown>): EditorInput => ({ kind: "agent-plan", key: "agent-plan:t1", data });

beforeEach(() => {
  vi.clearAllMocks();
  provideEditorService({ openFile: backend.openFile } as unknown as EditorService);
  useAgents.setState({ tasks: new Map([["t1", task]]), entries: new Map(), loaded: true });
});

afterEach(() => {
  provideEditorService(undefined);
  useAgents.setState({ tasks: new Map(), entries: new Map() });
});

describe("PlanTab", () => {
  it("renders the plan file and opens it in the editor", async () => {
    render(<PlanTab input={input({ task: "t1", path: "/Users/dev/.qoder/plans/plan.md" })} />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Disk Plan" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Open File" }));
    expect(backend.openFile).toHaveBeenCalledWith("/Users/dev/.qoder/plans/plan.md", { focus: true });
  });

  it("renders a conversation plan snapshot without a file", () => {
    render(<PlanTab input={input({ task: "t1", markdown: "# Snapshot Plan\n\nStep one." })} />);
    expect(screen.getByRole("heading", { name: "Snapshot Plan" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open File" })).toBeNull();
  });
});
