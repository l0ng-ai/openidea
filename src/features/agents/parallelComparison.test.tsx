import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  AgentBatchCreated,
  AgentConfigOption,
  AgentEntry,
  AgentProvider,
  AgentTask,
  NewAgentBatch,
} from "@/bindings";
import { useProject } from "@/platform/project";
import { registerActions } from "@/platform/actions";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { promptInput } from "@/workbench/inputDialogs";
import { confirm, confirmChecked } from "@/workbench/messages";
import {
  collectBatchTasks,
  comparisonBatchIdFromKey,
  comparisonRowKey,
  formatDurationShort,
  formatTokensShort,
  parseJudgeScorecard,
} from "./compareModel";
import { HomeEditor } from "./HomeEditor";
import { ParallelComparisonEditor } from "./ParallelComparisonEditor";
import { AgentsView } from "./AgentsView";
import { COMPARE_KIND, compareKey } from "./model";
import {
  HOME,
  clearCompareTargets,
  disconnect,
  startCarriedTask,
  updateComposer,
  updateDraft,
  useAgents,
} from "./store";

const ipcMocks = vi.hoisted(() => ({
  providers: [] as AgentProvider[],
  changesByTask: {} as Record<string, unknown[]>,
  activeInput: null as { kind: string; key: string; data?: unknown } | null,
  createBatch: vi.fn(),
  prompt: vi.fn(),
  accept: vi.fn(),
  unaccept: vi.fn(),
  swap: vi.fn(),
  judge: vi.fn(),
  renameBatch: vi.fn(),
  deleteTask: vi.fn(),
  openInput: vi.fn(),
  closeInput: vi.fn(),
  notify: vi.fn(),
}));

const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      agentProviders: () => ok(ipcMocks.providers),
      agentRefreshModels: (provider: string) =>
        ok({
          provider,
          config: ipcMocks.providers.find((p) => p.id === provider)?.config ?? [],
          thoughtLevels: ipcMocks.providers.find((p) => p.id === provider)?.thoughtLevels ?? {},
          refreshing: false,
          refreshedAtMs: Date.now(),
          retryAtMs: null,
          error: null,
        }),
      agentProbe: () => ok(null),
      agentHermesProfiles: () => ok([]),
      vcsBranchInfo: () => ok({ head: "main", headCommit: "abc12345" }),
      vcsBranches: () => ok([{ name: "main", remote: false }]),
      vcsWorktrees: () => ok([]),
      agentCreateBatch: (req: NewAgentBatch) => ipcMocks.createBatch(req),
      agentPrompt: (task: string, prompt: unknown, now: boolean) => ipcMocks.prompt(task, prompt, now),
      agentAcceptChanges: (task: string, paths: string[] | null) => ipcMocks.accept(task, paths),
      agentUnacceptChanges: (task: string) => ipcMocks.unaccept(task),
      agentSwapAcceptedChanges: (fromTask: string, toTask: string, paths: string[] | null) =>
        ipcMocks.swap(fromTask, toTask, paths),
      agentJudgeBatch: (batchId: string, target: unknown) => ipcMocks.judge(batchId, target),
      agentRenameBatch: (batchId: string, title: string) => ipcMocks.renameBatch(batchId, title),
      agentDelete: (task: string, removeWorktree: boolean) => ipcMocks.deleteTask(task, removeWorktree),
      get agentConversation(): ReturnType<typeof conversationOf> {
        return conversationOf(this.agentEntries);
      },
      agentEntries: () => ok([]),
      agentChanges: (task: string) => ok((ipcMocks.changesByTask[task] ?? []) as never),
    },
  };
});

vi.mock("@/workbench/contributions", async (original) => {
  const real = await original<typeof import("@/workbench/contributions")>();
  return {
    ...real,
    notifications: () => ({ ...real.notifications(), notify: ipcMocks.notify }),
    maybeEditorService: () => ({
      activePath: () => null,
      activeInput: () => ipcMocks.activeInput,
      onActiveInputChange: () => () => {},
      openTabs: () => [],
    }),
    editorService: () => ({
      openInput: ipcMocks.openInput,
      closeInput: ipcMocks.closeInput,
      openTabs: () => [],
    }),
  };
});

vi.mock("@/workbench/inputDialogs", () => ({
  promptInput: vi.fn(async () => null),
}));

vi.mock("@/workbench/messages", () => ({
  confirm: vi.fn(async () => true),
  confirmChecked: vi.fn(async () => ({ checked: true })),
  showError: vi.fn(async () => {}),
}));

const modelOption = (values: string[], current: string): AgentConfigOption => ({
  id: "model",
  category: "model",
  name: "Model",
  description: null,
  current,
  via: "option",
  values: values.map((v) => ({ value: v, name: v, description: null })),
});

const effortOption = (values: string[], current: string): AgentConfigOption => ({
  id: "effort",
  category: "thought_level",
  name: "Reasoning",
  description: null,
  current,
  via: "option",
  values: values.map((v) => ({ value: v, name: v, description: null })),
});

function makeProvider(id: string, name: string, models: string[]): AgentProvider {
  return {
    id,
    name,
    command: id,
    program: id,
    args: [],
    defaultProgram: null,
    defaultArgs: [],
    loginHint: null,
    commandOverridden: false,
    commandEditable: true,
    commandReadOnlyReason: null,
    installed: true,
    env: {},
    commands: [],
    source: { kind: "builtin" },
    config: [modelOption(models, models[0]!), effortOption(["low", "medium", "high"], "medium")],
    thoughtLevels: Object.fromEntries(models.map((m) => [m, [effortOption(["low", "medium", "high"], "medium")]])),
  };
}

function makeBatchTask(
  id: string,
  batchId: string,
  index: number,
  count: number,
  label: string,
  overrides: Partial<AgentTask> = {},
): AgentTask {
  return {
    projectRoot: "/repo",
    id,
    title: "Add profile display name validation",
    provider: index === 0 ? "claude" : "codex",
    model: index === 0 ? "opus-4.6" : "gpt-5.4",
    status: "ready",
    isolation: "worktree",
    cwd: `/repo.worktrees/attempt-${index + 1}`,
    branch: `agent/profile-validation-${index + 1}`,
    base: "main",
    baseCommit: "abc12345",
    error: null,
    createdMs: 1000 + index,
    updatedMs: 2000 + index,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    stats: { tokens: { input: 12000 * (index + 1), cached: 0, output: 3000 * (index + 1) }, compressions: 0 },
    batch: { id: batchId, role: "attempt", index, count, label },
    applied: false,
    ...overrides,
  };
}

describe("comparison row keys", () => {
  it("give back the batch id whatever the section key holds", () => {
    expect(comparisonBatchIdFromKey(comparisonRowKey("g:ready", "b1"))).toBe("b1");
    expect(comparisonBatchIdFromKey(comparisonRowKey("custom:a:b", "b2"))).toBe("b2");
    expect(comparisonBatchIdFromKey("task-id")).toBeNull();
    expect(comparisonBatchIdFromKey("cmp:g:ready")).toBeNull();
  });
});

describe("collectBatchTasks title fallback", () => {
  it("falls back to the judge title when attempts have blank or whitespace-only titles", () => {
    const batchId = "b-fallback";
    const a1 = makeBatchTask("a1", batchId, 0, 2, "Claude", { title: "" });
    const a2 = makeBatchTask("a2", batchId, 1, 2, "Codex", { title: "   " });
    const judge: AgentTask = {
      ...makeBatchTask("j1", batchId, 0, 2, "Claude", { title: "Judge: Add profile display name validation" }),
      batch: { id: batchId, role: "judge", index: 0, count: 2, label: "Claude" },
    };
    expect(collectBatchTasks([a1, a2, judge], batchId).title).toBe("Add profile display name validation");
    expect(collectBatchTasks([a1, a2], batchId).title).toBe("");
  });

  it("prefers the first non-blank attempt title in index order over the judge title", () => {
    const batchId = "b-named";
    const a2 = makeBatchTask("a2", batchId, 1, 2, "Codex", { title: "Second attempt" });
    const a1 = makeBatchTask("a1", batchId, 0, 2, "Claude", { title: "First attempt" });
    const judge: AgentTask = {
      ...makeBatchTask("j1", batchId, 0, 2, "Claude", { title: "Judge: Judge title" }),
      batch: { id: batchId, role: "judge", index: 0, count: 2, label: "Claude" },
    };
    expect(collectBatchTasks([a2, judge, a1], batchId).title).toBe("First attempt");
  });
});

describe("parallel model comparison", () => {
  beforeEach(() => {
    disconnect();
    clearCompareTargets();
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(confirmChecked).mockResolvedValue({ checked: true });
    ipcMocks.changesByTask = {};
    ipcMocks.activeInput = null;
    ipcMocks.openInput.mockReset().mockResolvedValue(undefined);
    ipcMocks.closeInput.mockReset().mockResolvedValue(true);
    ipcMocks.prompt.mockReset().mockResolvedValue(ok(null));
    ipcMocks.accept.mockReset().mockResolvedValue(ok({ accepted: ["src/form.ts"], skipped: [] }));
    ipcMocks.unaccept.mockReset().mockResolvedValue(ok({ accepted: ["src/form.ts"], skipped: [] }));
    ipcMocks.swap.mockReset().mockResolvedValue(ok({ accepted: ["src/form.ts"], skipped: [] }));
    ipcMocks.judge.mockReset();
    ipcMocks.renameBatch.mockReset().mockResolvedValue(ok(null));
    ipcMocks.deleteTask.mockReset().mockResolvedValue(ok(null));
    vi.mocked(promptInput).mockReset().mockResolvedValue(null);
    ipcMocks.notify.mockReset();
    ipcMocks.providers = [
      makeProvider("claude", "Claude Code", ["opus-4.6", "sonnet-4.6"]),
      makeProvider("codex", "Codex", ["gpt-5.4"]),
    ];
    useProject.setState({
      project: { name: "repo", root: "/repo", isGit: true } as never,
      settings: null,
    });
    useAgents.setState({
      loaded: true,
      providers: ipcMocks.providers,
    });
    updateDraft({ provider: "claude", config: {}, isolation: "local", isolationChosen: false });
  });

  afterEach(() => {
    hideContextMenu();
    cleanup();
    disconnect();
  });

  it("waits for provider discovery before refusing a carried comparison", async () => {
    // The destination window consumes the launch before `agentProviders` returns. An empty list
    // then means discovery is pending, not that the carried models are gone.
    const batchId = "batch-carried";
    const t1 = makeBatchTask("t1", batchId, 0, 2, "Claude Code · opus-4.6");
    const t2 = makeBatchTask("t2", batchId, 1, 2, "Claude Code · sonnet-4.6");
    ipcMocks.createBatch.mockResolvedValue(ok({ batchId, tasks: [t1, t2], failures: [] } satisfies AgentBatchCreated));
    useAgents.setState({ providers: [] });
    await act(async () => {
      await startCarriedTask({
        prompt: { text: "Compare the two approaches", images: [] } as never,
        provider: "claude",
        config: [],
        isolation: "local",
        base: null,
        worktreePath: null,
        mcpOverrides: {},
        skillOverrides: {},
        memoryOverrides: null,
        idle: false,
        swarm: false,
        compareTargets: [
          { provider: "claude", config: { model: "opus-4.6" } },
          { provider: "claude", config: { model: "sonnet-4.6" } },
        ],
        compareJudge: null,
      } as never);
    });
    expect(ipcMocks.createBatch).toHaveBeenCalledTimes(1);
    const sent = ipcMocks.createBatch.mock.calls[0]![0] as NewAgentBatch;
    // Without the wait, an empty list made every slot resolve to no options at all: the batch
    // was posted with an empty config per target and the backend's default model ran instead.
    expect(sent.targets.map((t) => t.config.find((c) => c.id === "model")?.value)).toEqual(["opus-4.6", "sonnet-4.6"]);
    expect(ipcMocks.notify).not.toHaveBeenCalled();
  });

  it("keeps a carried slot's explicit effort choice", async () => {
    // The popup stores a slot's reasoning effort beside its model in `slot.config`. The carry
    // maps each slot through `buildTargetRequest`, which resolves per-model options from the
    // draft's thought levels: a carried draft has none, so the explicit choice must survive.
    const batchId = "batch-effort";
    const t1 = makeBatchTask("t1", batchId, 0, 2, "Claude Code · opus-4.6");
    const t2 = makeBatchTask("t2", batchId, 1, 2, "Claude Code · sonnet-4.6");
    ipcMocks.createBatch.mockResolvedValue(ok({ batchId, tasks: [t1, t2], failures: [] } satisfies AgentBatchCreated));
    await act(async () => {
      await startCarriedTask({
        prompt: { text: "Compare the two approaches", images: [] } as never,
        provider: "claude",
        config: [],
        isolation: "local",
        base: null,
        worktreePath: null,
        mcpOverrides: {},
        skillOverrides: {},
        memoryOverrides: null,
        idle: false,
        swarm: false,
        compareTargets: [
          { provider: "claude", config: { model: "opus-4.6", effort: "high" } },
          { provider: "claude", config: { model: "sonnet-4.6", effort: "low" } },
        ],
        compareJudge: null,
      } as never);
    });
    const sent = ipcMocks.createBatch.mock.calls[0]![0] as NewAgentBatch;
    expect(sent.targets.map((t) => t.config.find((c) => c.id === "effort")?.value)).toEqual(["high", "low"]);
  });

  it("refuses a carried comparison whose model this window no longer offers", async () => {
    // A launch carried from another window names a model this window's provider list does
    // not hold. The snapshot mapping used to post it anyway; it must refuse, and say why.
    await act(async () => {
      await startCarriedTask({
        prompt: { text: "Compare the two approaches", images: [] } as never,
        provider: "claude",
        config: [],
        isolation: "local",
        base: null,
        worktreePath: null,
        mcpOverrides: {},
        skillOverrides: {},
        memoryOverrides: null,
        idle: false,
        swarm: false,
        compareTargets: [
          { provider: "claude", config: { model: "opus-4.6" } },
          { provider: "claude", config: { model: "retired-model" } },
        ],
        compareJudge: null,
      } as never);
    });
    expect(ipcMocks.createBatch).not.toHaveBeenCalled();
    expect(ipcMocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: expect.stringContaining("Couldn't start the comparison") }),
    );
  });

  it("parses structured judge scorecards and formats durations and tokens", () => {
    const entries: AgentEntry[] = [
      {
        type: "agent",
        text: [
          "```openidea-judge-scorecard",
          JSON.stringify({
            recommendedAttempt: 2,
            headline: "Codex gpt-5.4 won",
            summary: "Attempt 2 validated empty and overlong names and passed all unit tests.",
            attempts: [
              {
                attempt: 1,
                solution: "Added length check only.",
                comparison: "Missed whitespace-only validation.",
                validation: "Tests not run.",
                codeQuality: "Clean CSS module usage.",
                checks: { tests: "notRun", build: "passed", lint: "passed" },
              },
              {
                attempt: 2,
                solution: "Added trimmed 1..50 validation and focused tests.",
                comparison: "Covered every edge case.",
                validation: "4 unit tests passed.",
                codeQuality: "Idiomatic and minimal.",
                checks: { tests: "passed", build: "passed", lint: "passed" },
              },
            ],
          }),
          "```",
          "Additional trade-off notes.",
        ].join("\n"),
      },
    ];
    const parsed = parseJudgeScorecard(entries);
    expect(parsed).not.toBeNull();
    expect(parsed!.recommendedAttempt).toBe(2);
    expect(parsed!.headline).toBe("Codex gpt-5.4 won");
    expect(parsed!.attempts).toHaveLength(2);
    expect(parsed!.attempts[1]!.checks.tests).toBe("passed");
    expect(parsed!.trailingNotes).toBe("Additional trade-off notes.");

    expect(formatDurationShort(45_000)).toBe("45s");
    expect(formatDurationShort(135_000)).toBe("2m 15s");
    expect(formatTokensShort(15_400)).toBe("15.4K");
    expect(formatTokensShort(1_140_000)).toBe("1.14M");
  });

  it("configures multiple models + judge in HomeEditor, auto-switches to worktree, and launches batch", async () => {
    const batchId = "batch-123";
    const t1 = makeBatchTask("t1", batchId, 0, 3, "Claude Code · opus-4.6 · medium");
    const t2 = makeBatchTask("t2", batchId, 1, 3, "Codex · gpt-5.4 · medium");
    const t3 = makeBatchTask("t3", batchId, 2, 3, "Codex · gpt-5.4 · medium #2");
    ipcMocks.createBatch.mockResolvedValue(
      ok({
        batchId,
        tasks: [t1, t2, t3],
        failures: [],
      } satisfies AgentBatchCreated),
    );

    render(<HomeEditor />);
    act(() => {
      updateComposer(HOME, { text: "Add profile display name validation" });
    });

    // Open Compare Models from the Add menu.
    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Compare Models…" }));
    expect(await screen.findByText("Select two or more models to run one prompt in parallel.")).toBeTruthy();

    // Seed already added opus-4.6; also select gpt-5.4 and duplicate it for a 3-attempt run.
    fireEvent.click(screen.getByRole("checkbox", { name: /gpt-5\.4/i }));
    await waitFor(() => expect(useAgents.getState().draft.isolation).toBe("worktree"));

    const dupButtons = screen.getAllByRole("button", { name: "Duplicate attempt" });
    fireEvent.click(dupButtons[1]!);

    fireEvent.click(screen.getByRole("button", { name: "Configure Judge" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    // The attempts can also share the local checkout.
    act(() => {
      updateDraft({ isolation: "local", compareIsolationChosen: true });
    });
    expect(screen.getByRole("button", { name: /Run 3 Attempts/i })).not.toBeDisabled();

    act(() => {
      updateDraft({ isolation: "worktree" });
    });

    const runBtn = screen.getByRole("button", { name: /Run 3 Attempts/i });
    expect(runBtn).not.toBeDisabled();
    fireEvent.click(runBtn);

    await waitFor(() => expect(ipcMocks.createBatch).toHaveBeenCalledTimes(1));
    const sentReq = ipcMocks.createBatch.mock.calls[0]![0] as NewAgentBatch;
    expect(sentReq.isolation).toBe("worktree");
    expect(sentReq.targets).toHaveLength(3);
    expect(sentReq.judge?.provider).toBe("claude");
    expect(ipcMocks.openInput).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: COMPARE_KIND,
        key: compareKey(batchId),
      }),
      expect.objectContaining({ focus: true }),
    );
  });

  it("keeps per-attempt effort and service_tier isolated from single-model draft and sends each slot's choice", async () => {
    const fastOpt = {
      ...effortOption(["false", "true"], "false"),
      id: "service_tier",
      category: "model_config",
      name: "Fast",
    };
    const claude = ipcMocks.providers[0]!;
    claude.thoughtLevels = {
      ...claude.thoughtLevels,
      "opus-4.6": [...(claude.thoughtLevels?.["opus-4.6"] ?? []), fastOpt],
    };
    ipcMocks.createBatch.mockResolvedValue(
      ok({
        batchId: "b-eff",
        tasks: [makeBatchTask("e1", "b-eff", 0, 2, "c1"), makeBatchTask("e2", "b-eff", 1, 2, "c2")],
        failures: [],
      } satisfies AgentBatchCreated),
    );
    const slotEffortBtn = (i: number) =>
      within(screen.getByTestId(`compare-slot-${i}`)).getByRole("button", { name: "Effort Level" });
    const chooseSlotEffort = (i: number, value: string) => {
      fireEvent.click(slotEffortBtn(i));
      fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: value }));
    };

    render(<HomeEditor />);
    act(() => updateComposer(HOME, { text: "Compare reasoning levels" }));
    fireEvent.click(screen.getByRole("button", { name: /^Model settings:/ }));
    fireEvent.click(screen.getByRole("switch", { name: "Fast" }));
    fireEvent.click(
      within(screen.getByRole("listbox", { name: "Effort Level" })).getByRole("option", { name: "high" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Compare Models…" }));
    expect(await screen.findByTestId("compare-slot-0")).toBeTruthy();

    expect(slotEffortBtn(0)).toHaveTextContent("high");
    fireEvent.click(screen.getByRole("button", { name: "Add another attempt" }));
    expect(slotEffortBtn(1)).toHaveTextContent("medium");

    chooseSlotEffort(0, "low");
    chooseSlotEffort(1, "high");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.click(screen.getByRole("button", { name: /Run 2 Attempts/i }));

    await waitFor(() => expect(ipcMocks.createBatch).toHaveBeenCalledTimes(1));
    expect((ipcMocks.createBatch.mock.calls[0]![0] as NewAgentBatch).targets.map((t) => t.config)).toEqual([
      [
        { id: "model", value: "opus-4.6" },
        { id: "effort", value: "low" },
        { id: "service_tier", value: "true" },
      ],
      [
        { id: "model", value: "opus-4.6" },
        { id: "effort", value: "high" },
      ],
    ]);
  });

  it("isolates per-model keys on single-slot close, ignores legacy draft effort, and falls back on stale slot effort", async () => {
    const slotEffortBtn = () =>
      within(screen.getByTestId("compare-slot-0")).getByRole("button", { name: "Effort Level" });
    updateDraft({ provider: "claude", config: {}, thoughtLevels: { "opus-4.6": { effort: "high" } } });
    render(<HomeEditor />);

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Compare Models…" }));
    expect(await screen.findByTestId("compare-slot-0")).toBeTruthy();
    fireEvent.click(slotEffortBtn());
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: "low" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(useAgents.getState().draft.config.effort).toBeUndefined();
    expect(useAgents.getState().draft.thoughtLevels?.["opus-4.6"]?.effort).toBe("low");

    act(() => updateDraft({ config: { model: "sonnet-4.6", effort: "high" } }));
    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Compare Models…" }));
    expect(slotEffortBtn()).toHaveTextContent("medium");

    act(() =>
      updateDraft({
        compareTargets: [{ id: "stale", provider: "claude", config: { model: "opus-4.6", effort: "removed" } }],
      }),
    );
    expect(slotEffortBtn()).toHaveTextContent("medium");
  });

  it("renders side-by-side grid, judge scorecard, broadcast follow-ups, and swap/undo accept in ParallelComparisonEditor", async () => {
    const batchId = "batch-cmp";
    const t1 = makeBatchTask("t1", batchId, 0, 2, "Claude Code · opus-4.6 · high", { applied: true });
    const t2 = makeBatchTask("t2", batchId, 1, 2, "Codex · gpt-5.4 · medium");
    const judgeTask: AgentTask = {
      ...makeBatchTask("j1", batchId, 0, 2, "Claude Code · sonnet-4.6"),
      title: "Judge: Add profile display name validation",
      isolation: "local",
      batch: { id: batchId, role: "judge", index: 0, count: 2, label: "Claude Code · sonnet-4.6" },
    };

    const tasksMap = new Map<string, AgentTask>([
      [t1.id, t1],
      [t2.id, t2],
      [judgeTask.id, judgeTask],
    ]);
    const entriesMap = new Map<string, AgentEntry[]>([
      [t1.id, [{ type: "user", text: "Prompt", attachments: [], sentMs: 1000, doneMs: 11_000 }]],
      [t2.id, [{ type: "user", text: "Prompt", attachments: [], sentMs: 1000, doneMs: 25_000 }]],
      [
        judgeTask.id,
        [
          {
            type: "agent",
            text: `\`\`\`openidea-judge-scorecard\n${JSON.stringify({
              recommendedAttempt: 2,
              headline: "Codex gpt-5.4 won",
              summary: "Attempt 2 handled whitespace names.",
              attempts: [
                {
                  attempt: 1,
                  solution: "Basic check",
                  comparison: "Missed trim",
                  validation: "Passed build",
                  codeQuality: "Good",
                  checks: { tests: "notRun", build: "passed", lint: "passed" },
                },
                {
                  attempt: 2,
                  solution: "Trimmed check + tests",
                  comparison: "Complete",
                  validation: "All tests passed",
                  codeQuality: "Clean",
                  checks: { tests: "passed", build: "passed", lint: "passed" },
                },
              ],
            })}\n\`\`\``,
          },
        ],
      ],
    ]);
    const t1Changes = [
      {
        path: `${t1.cwd}/src/form.ts`,
        relPath: "src/form.ts",
        kind: "modified" as const,
        added: 10,
        removed: 2,
        oldPath: null,
        repo: null,
      },
    ];
    const t2Changes = [
      {
        path: `${t2.cwd}/src/form.ts`,
        relPath: "src/form.ts",
        kind: "modified" as const,
        added: 18,
        removed: 4,
        oldPath: null,
        repo: null,
      },
    ];
    ipcMocks.changesByTask = { [t1.id]: t1Changes, [t2.id]: t2Changes };
    const changesMap = new Map([
      [t1.id, t1Changes],
      [t2.id, t2Changes],
    ]);

    useAgents.setState({ tasks: tasksMap, entries: entriesMap, changes: changesMap });
    expect(collectBatchTasks(tasksMap.values(), batchId).attempts).toHaveLength(2);

    render(<ParallelComparisonEditor input={{ kind: COMPARE_KIND, key: compareKey(batchId), data: { batchId } }} />);

    // Both attempt tiles render with Accepted on #1 and Recommended + Swap on #2.
    expect(screen.getByText("Claude Code · opus-4.6 · high")).toBeTruthy();
    expect(screen.getByText("Codex · gpt-5.4 · medium")).toBeTruthy();
    expect(screen.getByText("Accepted")).toBeTruthy();
    expect(screen.getByText("Recommended")).toBeTruthy();

    // Swap from t1 to t2 calls agentSwapAcceptedChanges.
    fireEvent.click(screen.getByRole("button", { name: "Swap" }));
    await waitFor(() => expect(ipcMocks.swap).toHaveBeenCalledWith("t1", "t2", null));

    // Undo on t1 calls agentUnacceptChanges.
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(ipcMocks.unaccept).toHaveBeenCalledWith("t1"));

    // Broadcast follow-up sends prompt to both attempts.
    act(() => {
      updateComposer(compareKey(batchId), { text: "Add an overlong 51-char test too" });
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(ipcMocks.prompt).toHaveBeenCalledTimes(2));

    // Switch to Scorecard tab and verify verdict headline & checks.
    fireEvent.click(screen.getByRole("tab", { name: /Scorecard/i }));
    expect(await screen.findByText("Codex gpt-5.4 won")).toBeTruthy();
    expect(screen.getByText("Attempt 2 handled whitespace names.")).toBeTruthy();
    expect(screen.getByText("Tests: passed")).toBeTruthy();
  });

  it("groups sibling comparison attempts under a collapsible Comparison row in AgentsView", async () => {
    const batchId = "batch-tree";
    const t1 = makeBatchTask("t1", batchId, 0, 2, "Claude Code · opus-4.6 · high");
    const t2 = makeBatchTask("t2", batchId, 1, 2, "Codex · gpt-5.4 · medium");
    useAgents.setState({
      loaded: true,
      docked: null,
      homeOpen: false,
      tasks: new Map([
        [t1.id, t1],
        [t2.id, t2],
      ]),
    });

    render(<AgentsView />);
    expect(await screen.findByText("Review ready")).toBeTruthy();
    expect(screen.getByText("Claude Code · opus-4.6 · high")).toBeTruthy();
    expect(screen.getByText("Codex · gpt-5.4 · medium")).toBeTruthy();
  });

  it("enables agents.openComparison only when a comparison task is active or selected", async () => {
    const { evaluateWhen, getContext } = await import("@/platform/context");
    const { setFocusedSession } = await import("./sessionFocus");
    const { taskActions, trackComparisonAvailability } = await import("./taskActions");

    const openAction = taskActions.find((a) => a.id === "agents.openComparison")!;
    expect(openAction.when).toBe("projectOpen && agentComparisonAvailable");

    const plainTask: AgentTask = {
      ...makeBatchTask("plain-1", "unused", 0, 1, "plain"),
      batch: undefined,
    };
    const cmpTask = makeBatchTask("cmp-1", "batch-when", 0, 2, "Claude · opus-4.6");

    useAgents.setState({
      loaded: true,
      docked: null,
      tasks: new Map([
        [plainTask.id, plainTask],
        [cmpTask.id, cmpTask],
      ]),
    });

    const dispose = trackComparisonAvailability();
    try {
      setFocusedSession(null);
      expect(Boolean(getContext().agentComparisonAvailable)).toBe(false);

      setFocusedSession({ taskId: plainTask.id, openFind: () => {} });
      expect(Boolean(getContext().agentComparisonAvailable)).toBe(false);

      setFocusedSession({ taskId: cmpTask.id, openFind: () => {} });
      expect(Boolean(getContext().agentComparisonAvailable)).toBe(true);
      expect(evaluateWhen(openAction.when, { ...getContext(), projectOpen: true })).toBe(true);

      const renameAction = taskActions.find((a) => a.id === "agents.renameComparison")!;
      expect(renameAction.enabled?.({ ctx: { ...getContext(), projectOpen: true } })).toBe(true);
      expect(renameAction.enabled?.({ ctx: { ...getContext(), projectOpen: false } })).toBe(false);
      expect(renameAction.enabled?.({ ctx: {}, arg: "batch-when" })).toBe(true);
    } finally {
      setFocusedSession(null);
      dispose();
    }
  });

  it("renames a model comparison from its AgentsView row menu, header menu, and active comparison tab action", async () => {
    const { activeComparisonBatchId, taskActions, taskMenu } = await import("./taskActions");
    const batchId = "batch-rename";
    const t1 = makeBatchTask("t1", batchId, 0, 2, "Claude Code · opus-4.6");
    const t2 = makeBatchTask("t2", batchId, 1, 2, "Codex · gpt-5.4");
    const plain: AgentTask = {
      ...makeBatchTask("plain", "other", 0, 1, "plain", { title: "Standalone task" }),
      batch: undefined,
    };
    useAgents.setState({
      loaded: true,
      docked: null,
      homeOpen: false,
      tasks: new Map([
        [t1.id, t1],
        [t2.id, t2],
        [plain.id, plain],
      ]),
    });

    // Mixed selection (one batch member + one unrelated task) must not offer batch actions.
    const mixedMenu = taskMenu([t1, plain]);
    expect(mixedMenu).not.toContainEqual(expect.objectContaining({ id: "comparison:open" }));
    expect(mixedMenu).not.toContainEqual(expect.objectContaining({ action: "agents.renameComparison" }));

    const dispose = registerActions(taskActions);
    try {
      vi.mocked(promptInput).mockResolvedValueOnce("Observability comparison");
      render(
        <>
          <AgentsView />
          <ContextMenuHost />
        </>,
      );

      // The comparison task is listed in the current project's rows and the cross-project
      // section; the row menu under test belongs to the task tree, which the section does not wrap.
      const cmpRow = (await screen.findAllByText("Add profile display name validation"))
        .map((el) => el.closest('[role="treeitem"]'))
        .find(Boolean)!;
      fireEvent.mouseDown(cmpRow, { button: 2 });
      fireEvent.contextMenu(cmpRow);

      const renameItem = screen.getByRole("menuitem", { name: "Rename…" });
      fireEvent.click(renameItem);

      await waitFor(() => expect(ipcMocks.renameBatch).toHaveBeenCalledWith(batchId, "Observability comparison"));
      expect(promptInput).toHaveBeenCalledWith({
        title: "Rename Model Comparison",
        label: "Name",
        initial: "Add profile display name validation",
        okLabel: "Rename",
      });
      cleanup();

      // Header context menu inside ParallelComparisonEditor omits Open Model Comparison and offers Rename….
      vi.mocked(promptInput).mockResolvedValueOnce("Header renamed");
      render(
        <>
          <ParallelComparisonEditor input={{ kind: COMPARE_KIND, key: compareKey(batchId), data: { batchId } }} />
          <ContextMenuHost />
        </>,
      );
      fireEvent.contextMenu(screen.getByTestId("comparison-header"));
      expect(screen.queryByRole("menuitem", { name: "Open Model Comparison" })).toBeNull();
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
      await waitFor(() => expect(ipcMocks.renameBatch).toHaveBeenCalledWith(batchId, "Header renamed"));

      // activeComparisonBatchId resolves when the active editor input is COMPARE_KIND.
      ipcMocks.activeInput = { kind: COMPARE_KIND, key: compareKey(batchId), data: { batchId } };
      expect(activeComparisonBatchId()).toBe(batchId);
    } finally {
      dispose();
    }
  });
});
