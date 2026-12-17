import type { AgentConfigOption, AgentEntry, AgentTask } from "@/bindings";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { emptyDraft, PLAN_MODE_PROMPT } from "../composerModel";
import { goalStartPrompt } from "../goalMode";
import { composerDraft, useAgents } from "../store";
import { MAX_AUTO_OPENED_PLANS, PlanCard, markPlanAutoOpened, resetAutoOpenedPlans } from "./PlanCard";

const backend = vi.hoisted(() => ({
  prompt: vi.fn(async (_task: string, _prompt: unknown, _now: boolean) => ({ status: "ok" as const, data: null })),
  setConfig: vi.fn(async (_task: string, _option: string, _value: string) => ({
    status: "ok" as const,
    data: null,
  })),
  openInput: vi.fn(async () => {}),
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      agentPrompt: backend.prompt,
      agentSetConfig: backend.setConfig,
    },
  };
});

const modeOption = (values: string[], current: string, defaultValue = "default"): AgentConfigOption => ({
  id: "mode",
  name: "Mode",
  description: null,
  category: "mode",
  current,
  defaultValue,
  via: "option",
  values: values.map((value) => ({ value, name: value, description: null })),
});

const task = (config: AgentConfigOption[] = [modeOption(["default", "acceptEdits"], "default")]): AgentTask => ({
  id: "t1",
  title: "Plan task",
  provider: "qodercn",
  model: "hy4",
  cwd: "/repo",
  projectRoot: "/repo",
  status: "ready",
  isolation: "local",
  branch: "main",
  base: "main",
  baseCommit: null,
  error: null,
  createdMs: 1,
  updatedMs: 2,
  config,
  commands: [],
  usage: null,
  queue: [],
});

const planEntries: AgentEntry[] = [
  {
    type: "user",
    text: `${PLAN_MODE_PROMPT}\n\nUpdate the README`,
    attachments: [],
    images: [],
    sentMs: 1,
    doneMs: 2,
    steered: false,
  },
  { type: "agent", text: "# Plan\n\n1. Edit README.md.\n2. Run tests." },
];

beforeEach(() => {
  vi.clearAllMocks();
  resetAutoOpenedPlans();
  provideEditorService({ openInput: backend.openInput } as unknown as EditorService);
  useAgents.setState({
    tasks: new Map([["t1", task()]]),
    entries: new Map([["t1", planEntries]]),
    composers: new Map([["t1", { ...emptyDraft(), planMode: true }]]),
    goals: new Map(),
  });
});

afterEach(() => {
  provideEditorService(undefined);
  useAgents.setState({
    tasks: new Map(),
    entries: new Map(),
    composers: new Map(),
    goals: new Map(),
  });
});

describe("PlanCard", () => {
  it("opens the plan document and executes it in goal or plan mode", async () => {
    render(<PlanCard task={task()} entries={planEntries} />);
    expect(screen.getByText("Implement this plan?")).toBeInTheDocument();
    expect(screen.getByText("Execute the plan")).toBeInTheDocument();
    expect(screen.getByText("Execute in goal mode")).toBeInTheDocument();
    await waitFor(() =>
      expect(backend.openInput).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "agent-plan",
          key: "agent-plan:t1",
          data: expect.objectContaining({ task: "t1" }),
        }),
        expect.objectContaining({ side: true, focus: false }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: /Execute the plan/ }));
    await waitFor(() => expect(backend.prompt).toHaveBeenCalled());
    expect(backend.prompt.mock.calls[0]?.[1]).toEqual({
      text: "Execute the plan you just created.",
      files: [],
      images: [],
    });
    expect(composerDraft("t1").planMode).not.toBe(true);
    expect(useAgents.getState().goals.get("t1")).toBeUndefined();
  });

  it("sends plan adjustments while keeping plan mode on", async () => {
    render(<PlanCard task={task()} entries={planEntries} />);
    const input = screen.getByPlaceholderText("Tell the agent how the plan should change…");
    fireEvent.change(input, { target: { value: "Also update CHANGELOG" } });
    fireEvent.click(screen.getByRole("button", { name: "Send plan changes" }));
    await waitFor(() => expect(backend.prompt).toHaveBeenCalled());
    expect(backend.prompt.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ text: `${PLAN_MODE_PROMPT}\n\nAlso update CHANGELOG` }),
    );
    expect(composerDraft("t1").planMode).toBe(true);
  });

  it("can be dismissed without leaving plan mode", () => {
    render(<PlanCard task={task()} entries={planEntries} />);
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByText("Implement this plan?")).toBeNull();
    expect(composerDraft("t1").planMode).toBe(true);
  });

  it("turns native plan mode off before executing a plan file", async () => {
    const nativeTask = task([modeOption(["default", "acceptEdits", "plan"], "plan", "acceptEdits")]);
    const entries: AgentEntry[] = [
      {
        type: "user",
        text: "Update dependencies",
        attachments: [],
        images: [],
        sentMs: 1,
        doneMs: 2,
        steered: false,
      },
      {
        type: "tool",
        id: "write-plan",
        title: "Write plan",
        kind: "edit",
        status: "completed",
        locations: ["/Users/dev/.qoder/plans/plan.md"],
        output: null,
        diffs: [],
      },
    ];
    useAgents.setState({
      tasks: new Map([["t1", nativeTask]]),
      entries: new Map([["t1", entries]]),
      composers: new Map([["t1", emptyDraft()]]),
    });
    render(<PlanCard task={nativeTask} entries={entries} />);
    expect(screen.getByText("Implement this plan?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Execute in goal mode/ }));
    await waitFor(() => expect(backend.setConfig).toHaveBeenCalledWith("t1", "mode", "acceptEdits"));
    await waitFor(() => expect(backend.prompt).toHaveBeenCalled());
    expect(backend.prompt.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ text: goalStartPrompt("Execute the plan you just created.") }),
    );
    const goal = useAgents.getState().goals.get("t1");
    expect(goal).toMatchObject({
      objective: "Execute the plan you just created.",
      status: "active",
      rounds: 1,
      maxRounds: 20,
    });
  });

  it("keeps the auto-opened plan cache bounded and ignores repeats", () => {
    expect(markPlanAutoOpened("t1:a")).toBe(true);
    expect(markPlanAutoOpened("t1:a")).toBe(false);
    for (let i = 0; i <= MAX_AUTO_OPENED_PLANS; i++) markPlanAutoOpened(`t:${i}`);
    expect(markPlanAutoOpened("t:0")).toBe(true);
  });
});
