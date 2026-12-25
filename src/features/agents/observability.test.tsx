import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentEntry,
  AgentTask,
  ObservabilityScope,
  SessionObservabilityReport,
  WorkspaceObservabilityReport,
} from "@/bindings";
import { closeSettings, openSettings, useSettingsDialog } from "@/features/settings/model/staging";
import { maybeEditorService, provideEditorService, type EditorService } from "@/workbench/contributions";
import { OBSERVABILITY_KEY, OBSERVABILITY_KIND } from "./model";
import {
  deriveLocalSessionReport,
  summarizeEntriesUsage,
  summarizeProcessEntries,
  useObservabilityUi,
  type ObservabilityBackend,
} from "./observabilityModel";
import { ObservabilitySettingsPage } from "./ObservabilitySettingsPage";
import { SessionUsageInspector } from "./SessionUsageInspector";
import { WorkspaceObservabilityEditor } from "./WorkspaceObservabilityEditor";

vi.mock("@/platform/choosePath", () => ({ choosePath: vi.fn().mockResolvedValue("/out/provenance") }));

vi.mock("./store", () => ({
  setTaskMcpOverrides: vi.fn().mockResolvedValue(undefined),
  setTaskSkillOverrides: vi.fn().mockResolvedValue(undefined),
  useAgents: Object.assign(
    (sel: (s: { tasks: Map<string, AgentTask>; entries: Map<string, AgentEntry[]> }) => unknown) =>
      sel({ tasks: new Map(), entries: new Map() }),
    {
      getState: () => ({
        tasks: new Map(),
        entries: new Map(),
        providers: [
          { id: "claude", name: "Claude Code" },
          { id: "codex", name: "Codex" },
        ],
      }),
    },
  ),
}));

const sampleTask: AgentTask = {
  id: "obs-task-1",
  title: "Verify K8s rollout guard",
  provider: "claude",
  status: "ready",
  isolation: "local",
  model: "claude-sonnet-4.6",
  cwd: "/repo",
  branch: "feat/k8s-guard",
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 1_000,
  updatedMs: 20_000,
  config: [],
  commands: [],
  usage: { used: 46_800, size: 200_000, cost: { amount: 0.14, currency: "USD" } },
  queue: [],
  mcpOverrides: {},
  skillOverrides: {},
};

const sampleEntries: AgentEntry[] = [
  {
    type: "user",
    text: "/verify check staging pod logs",
    attachments: [],
    images: [],
    sentMs: 1_000,
    doneMs: 19_400,
    steered: false,
    recovery: null,
    retryAttempt: null,
    turnTokens: { input: 3200, cached: 800, output: 1500 },
  },
  {
    type: "tool",
    id: "c1",
    title: "openidea: dengliu_kubernetes__inspect_resource",
    kind: "other",
    status: "completed",
    locations: [],
    images: [],
    output: "pod healthy",
    diffs: [],
    startedMs: 2_000,
    endedMs: 3_420,
    command: null,
    description: null,
    attribution: {
      rawName: "mcp__openidea__dengliu_kubernetes__inspect_resource",
      category: "mcp",
      mcpServer: "openidea",
      mcpTool: "dengliu_kubernetes__inspect_resource",
      skillName: null,
      memoryEntryId: null,
      memoryOp: null,
      plugin: { ecosystem: "ideWasm", id: "dengliu.kubernetes", name: "Kubernetes" },
      confidence: "observed",
      permissionWaitMs: 600,
      resultBytes: 11_400,
    },
  },
  {
    type: "tool",
    id: "c2",
    title: "Load skill: verify",
    kind: "other",
    status: "completed",
    locations: [],
    images: [],
    output: "loaded",
    diffs: [],
    startedMs: 4_000,
    endedMs: 4_500,
    command: null,
    description: null,
    attribution: {
      rawName: "Skill",
      category: "skill",
      mcpServer: null,
      mcpTool: null,
      skillName: "verify",
      memoryEntryId: null,
      memoryOp: null,
      plugin: null,
      confidence: "observed",
      permissionWaitMs: null,
      resultBytes: 240,
    },
  },
  {
    type: "tool",
    id: "c3",
    title: "Read .claude/rules/rust.md",
    kind: "read",
    status: "completed",
    locations: ["/repo/.claude/rules/rust.md"],
    images: [],
    output: "rules",
    diffs: [],
    startedMs: 5_000,
    endedMs: 5_100,
    command: null,
    description: null,
    attribution: {
      rawName: "Read",
      category: "builtin",
      mcpServer: null,
      mcpTool: null,
      skillName: null,
      memoryEntryId: "claudeWorkspace::.claude/rules/rust.md",
      memoryOp: "read",
      plugin: null,
      confidence: "observed",
      permissionWaitMs: null,
      resultBytes: 1200,
    },
  },
  {
    type: "tool",
    id: "c4",
    title: "github: get_pr_diff",
    kind: "other",
    status: "failed",
    locations: [],
    images: [],
    output: "rate limited",
    diffs: [],
    startedMs: 6_000,
    endedMs: 8_140,
    command: null,
    description: null,
    attribution: {
      rawName: "mcp__github__get_pr_diff",
      category: "mcp",
      mcpServer: "github",
      mcpTool: "get_pr_diff",
      skillName: null,
      memoryEntryId: null,
      memoryOp: null,
      plugin: { ecosystem: "agentBundle", id: "gh-tools", name: "GitHub Workflow" },
      confidence: "observed",
      permissionWaitMs: null,
      resultBytes: 400,
    },
  },
];

afterEach(() => {
  cleanup();
  useObservabilityUi.setState({ byTask: {} });
});

describe("observabilityModel", () => {
  it("computes Level 0 ambient telemetry counters directly from entries", () => {
    const summary = summarizeEntriesUsage(sampleEntries);
    expect(summary.totalCalls).toBe(4);
    expect(summary.mcpCalls).toBe(2);
    expect(summary.skillUses).toBe(1);
    expect(summary.memoryOps).toBe(1);
    expect(summary.failures).toBe(1);
    expect(summary.mcpByServer.get("openidea")).toEqual({ calls: 1, failures: 0 });
    expect(summary.mcpByServer.get("github")).toEqual({ calls: 1, failures: 1 });
    expect(summary.skillsByName.get("verify")).toBe(1);

    const proc = summarizeProcessEntries(sampleEntries.slice(1));
    expect(proc.mcp).toHaveLength(2);
    expect(proc.servers).toEqual(["openidea", "github"]);
    expect(proc.skillNames).toEqual(["verify"]);
    expect(proc.memory).toHaveLength(1);
    expect(proc.failed).toHaveLength(1);
    expect(proc.failed[0]).toBe(proc.mcp[1]);
  });

  it("derives three-state local session reports separating Observed vs LoadedOnly vs Unused", () => {
    const report = deriveLocalSessionReport(
      sampleTask,
      sampleEntries,
      { kind: "session" },
      {
        mcpServers: [
          {
            id: "user::linear",
            name: "linear",
            scope: "user",
            transport: "http",
            enabled: true,
            command: null,
            args: [],
            env: [],
            url: "https://linear.invalid/mcp",
            headers: [],
            agents: [],
            unapproved: false,
          },
        ],
        memories: {
          entries: [
            {
              id: "workspace::AGENTS.md",
              title: "AGENTS.md",
              description: "Workspace instructions",
              kind: "instruction",
              source: "workspace",
              alsoIn: [],
              path: "/repo/AGENTS.md",
              paths: [],
              approxTokens: 1200,
              lineCount: 150,
              byteLen: 4800,
              writable: false,
              valid: true,
              warnings: [],
            },
            {
              id: "claudeWorkspace::.claude/rules/rust.md",
              title: "rust.md",
              description: "Rust rules",
              kind: "rule",
              source: "claudeWorkspace",
              alsoIn: [],
              path: "/repo/.claude/rules/rust.md",
              paths: ["**/*.rs"],
              approxTokens: 400,
              lineCount: 50,
              byteLen: 1600,
              writable: false,
              valid: true,
              warnings: [],
            },
          ],
          providers: [],
          workspaceTrusted: true,
        },
        skills: [],
      },
    );

    expect(report.kpis.totalCalls).toBe(4);
    expect(report.kpis.failures).toBe(1);
    expect(report.mcpServers.find((s) => s.name === "linear")?.state).toBe("unused");
    expect(report.memories.find((m) => m.title === "AGENTS.md")?.state).toBe("loadedOnly");
    expect(report.memories.find((m) => m.title === "rust.md")?.state).toBe("invoked");
    expect(report.plugins.some((p) => p.id === "dengliu.kubernetes" && p.ecosystem === "ideWasm")).toBe(true);
    expect(report.plugins.some((p) => p.id === "gh-tools" && p.ecosystem === "agentBundle")).toBe(true);
  });
});

describe("SessionUsageInspector & WorkspaceObservabilityEditor", () => {
  it("shows the tokens of the whole session, of a turn, and what is missing", async () => {
    const user = sampleEntries[0]! as Extract<AgentEntry, { type: "user" }>;
    const entries: AgentEntry[] = [
      ...sampleEntries,
      { ...user, turnTokens: { input: 1_250_000, cached: 1_000_000, output: 2_500 } },
      { ...user, turnTokens: null },
      { ...user, turnTokens: null, doneMs: null },
    ];
    const kpis = async (scope: ObservabilityScope) => {
      const report = deriveLocalSessionReport({ ...sampleTask, status: "running" }, entries, scope);
      const backend: ObservabilityBackend = {
        sessionReport: vi.fn().mockResolvedValue({ ...report, scope: { kind: "session" } }),
        workspaceReport: vi.fn(),
        exportOtel: vi.fn(),
        saveProvenance: vi.fn(),
      };
      render(<SessionUsageInspector task={sampleTask} entries={entries} entriesRevision={1} backend={backend} />);
      const text = (await screen.findByTestId("usage-kpi-strip")).textContent;
      cleanup();
      return text;
    };
    // Three finished turns, one of them without counts, and a running one.
    const session = await kpis({ kind: "session" });
    expect(session).toContain("Total Tokens1.3Min 1.3M · cached 1M · out 4kTurns without counts: 1");
    const second = await kpis({ kind: "turn", turn: 2 });
    expect(second).toContain("Total Tokens1.3Min 1.3M · cached 1M · out 2.5k");
    expect(second).not.toContain("without counts");
    expect(await kpis({ kind: "turn", turn: 3 })).toContain("Total TokensUnavailableNo token counts reported");
  });

  it("renders every facet, provenance separation, and trace waterfall", async () => {
    const report: SessionObservabilityReport = deriveLocalSessionReport(sampleTask, sampleEntries, { kind: "session" });
    const backend: ObservabilityBackend = {
      sessionReport: vi.fn().mockResolvedValue(report),
      workspaceReport: vi.fn(),
      exportOtel: vi.fn().mockResolvedValue({ json: "{}", spanCount: 5, truncated: false, pushedToOtlp: false }),
      saveProvenance: vi.fn(),
    };

    render(<SessionUsageInspector task={sampleTask} entries={sampleEntries} entriesRevision={1} backend={backend} />);

    await waitFor(() => expect(screen.getByTestId("usage-mcp-table")).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: /^Trace$/i }));
    expect(screen.getByTestId("usage-waterfall")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /Skills/i }));
    expect(screen.getByTestId("usage-skills-table")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /Memory/i }));
    expect(screen.getByTestId("usage-memory-table")).toBeTruthy();
    expect(screen.getByText(/LoadedOnly/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /Plugins/i }));
    expect(screen.getByTestId("usage-plugins-table")).toBeTruthy();
    expect(screen.getByText("Kubernetes")).toBeTruthy();
    expect(screen.getByText("GitHub Workflow")).toBeTruthy();
  });

  it("attributes changed files to the turns and agents that changed them", async () => {
    type ToolEntry = Extract<AgentEntry, { type: "tool" }>;
    const edit = (id: string, status: ToolEntry["status"], diffs: ToolEntry["diffs"]): AgentEntry => ({
      ...(sampleEntries[3] as ToolEntry),
      id,
      kind: "edit",
      status,
      diffs,
      attribution: null,
    });
    const user = (text: string): AgentEntry => ({
      ...(sampleEntries[0] as Extract<AgentEntry, { type: "user" }>),
      text,
    });
    const entries: AgentEntry[] = [
      user("Turn one"),
      edit("e1", "completed", [{ path: "/repo/src/lib.rs", added: 4, removed: 1 }]),
      edit("e2", "failed", [{ path: "/repo/src/main.rs", added: 9, removed: 9 }]),
      {
        ...(user("Turn two") as Extract<AgentEntry, { type: "user" }>),
        // Generated by a shell command after e3: no edit event reports it.
        turnDiffs: [{ path: "/repo/gen/schema.rs", added: 12, removed: 0, afterToolId: "e3" }],
      },
      edit("e3", "completed", [{ path: "src/lib.rs", added: 2, removed: 0 }]),
    ];
    // Claude wrote entries 0..3, then the task was handed to Codex.
    const task: AgentTask = { ...sampleTask, provider: "codex", previousAgents: [{ provider: "claude", endEntry: 3 }] };
    const report = deriveLocalSessionReport(task, entries, { kind: "session" });
    expect(report.changes).toEqual([
      {
        path: "/repo/gen/schema.rs",
        displayPath: "gen/schema.rs",
        added: 12,
        removed: 0,
        edits: 0,
        turns: [2],
        providers: ["codex"],
        subagentIds: [],
        outsideEdit: true,
        lastEntryIndex: 4,
      },
      {
        path: "/repo/src/lib.rs",
        displayPath: "src/lib.rs",
        added: 6,
        removed: 1,
        edits: 2,
        turns: [1, 2],
        providers: ["claude", "codex"],
        subagentIds: [],
        outsideEdit: false,
        lastEntryIndex: 4,
      },
    ]);
    // The totals count what the file list does: no failed edits, but working-copy changes.
    expect(report.turns.map((t) => [t.addedLines, t.removedLines])).toEqual([
      [4, 1],
      [12 + 2, 0],
    ]);
    expect(deriveLocalSessionReport(task, entries, { kind: "turn", turn: 1 }).changes).toMatchObject([
      { displayPath: "src/lib.rs", providers: ["claude"] },
    ]);

    const onJumpToEntry = vi.fn();
    const backend: ObservabilityBackend = {
      sessionReport: vi.fn().mockResolvedValue(report),
      workspaceReport: vi.fn(),
      exportOtel: vi.fn(),
      saveProvenance: vi.fn(),
    };
    render(
      <SessionUsageInspector
        task={task}
        entries={entries}
        entriesRevision={1}
        backend={backend}
        onJumpToEntry={onJumpToEntry}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("usage-mcp-table")).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: /Changes/i }));
    const table = screen.getByTestId("usage-changes-table");
    expect(table.textContent).toContain("src/lib.rs");
    expect(table.textContent).toContain("+6");
    expect(table.textContent).toContain("T1, T2");
    expect(table.textContent).toContain("Claude Code, Codex");
    const generatedRow = within(table)
      .getAllByRole("row")
      .find((row) => row.textContent?.includes("gen/schema.rs"))!;
    expect(generatedRow.textContent).toContain("Changed outside an edit");
    fireEvent.click(within(generatedRow).getByRole("button", { name: "Show" }));
    expect(onJumpToEntry).toHaveBeenCalledWith(4);
  });

  it("credits a file to both agents and the subagent, and shows whichever changed it last", async () => {
    const base = deriveLocalSessionReport(sampleTask, sampleEntries, { kind: "session" });
    const row = {
      added: 2,
      removed: 0,
      edits: 2,
      turns: [1, 2],
      providers: ["claude", "codex"],
      subagentIds: ["sub_claude"],
      outsideEdit: false,
    };
    const report: SessionObservabilityReport = {
      ...base,
      subagents: [
        { id: "sub_claude", title: "probe", status: "done", toolCalls: 1, failures: 0, durationMs: 200, turnIndex: 1 },
      ],
      changes: [
        // Codex edited the file after Claude's subagent: Show goes to Codex's entry.
        { ...row, path: "/repo/src/probe.rs", displayPath: "src/probe.rs", lastEntryIndex: 3 },
        // The subagent made the latest change: Show opens the subagent.
        { ...row, path: "/repo/src/timeout.rs", displayPath: "src/timeout.rs", lastSubagentId: "sub_claude" },
      ],
    };
    const onJumpToEntry = vi.fn();
    const onOpenSubagent = vi.fn();
    const backend: ObservabilityBackend = {
      sessionReport: vi.fn().mockResolvedValue(report),
      workspaceReport: vi.fn(),
      exportOtel: vi.fn(),
      saveProvenance: vi.fn(),
    };
    render(
      <SessionUsageInspector
        task={sampleTask}
        entries={sampleEntries}
        entriesRevision={1}
        backend={backend}
        onJumpToEntry={onJumpToEntry}
        onOpenSubagent={onOpenSubagent}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("usage-mcp-table")).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: /Changes/i }));
    const rows = within(screen.getByTestId("usage-changes-table")).getAllByRole("row");
    const rowOf = (path: string) => rows.find((r) => r.textContent?.includes(path))!;
    expect(rowOf("src/probe.rs").textContent).toContain("Claude Code, Codex, Subagent: probe");
    fireEvent.click(within(rowOf("src/probe.rs")).getByRole("button", { name: "Show" }));
    expect(onJumpToEntry).toHaveBeenCalledWith(3);
    expect(onOpenSubagent).not.toHaveBeenCalled();
    fireEvent.click(within(rowOf("src/timeout.rs")).getByRole("button", { name: "Show" }));
    expect(onOpenSubagent).toHaveBeenCalledWith("sub_claude");
  });

  it("saves the session's AI provenance to the chosen folder", async () => {
    const report = deriveLocalSessionReport(sampleTask, sampleEntries, { kind: "session" });
    const backend: ObservabilityBackend = {
      sessionReport: vi.fn().mockResolvedValue(report),
      workspaceReport: vi.fn(),
      exportOtel: vi.fn(),
      saveProvenance: vi.fn().mockResolvedValue(["/out/provenance/a.md", "/out/provenance/a.json"]),
    };
    render(<SessionUsageInspector task={sampleTask} entries={sampleEntries} entriesRevision={1} backend={backend} />);
    await waitFor(() => expect(screen.getByTestId("usage-mcp-table")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Save AI Provenance…" }));
    await waitFor(() => expect(backend.saveProvenance).toHaveBeenCalledWith(sampleTask.id, "/out/provenance"));
  });

  it("renders WorkspaceObservabilityEditor with dead-weight report, hotspots, and plugin impact", async () => {
    const wsReport: WorkspaceObservabilityReport = {
      range: "days7",
      kind: "all",
      totalTasks: 12,
      interactiveTasks: 8,
      swarmTasks: 2,
      automationTasks: 2,
      totalTurns: 48,
      totalCalls: 310,
      ideMcpCalls: 120,
      extMcpCalls: 45,
      builtinCalls: 145,
      totalFailures: 6,
      errorRate: 1.9,
      reclaimableSchemaTokens: 2800,
      deadWeight: [
        {
          id: "user::linear",
          name: "linear",
          kind: "mcpServer",
          attachedTasks: 10,
          estTokensPerTurn: 2800,
          disableTarget: "user::linear",
          scope: "user",
        },
      ],
      hotspots: [
        {
          key: "github:get_pr_diff",
          displayName: "github: get_pr_diff",
          category: "mcp",
          server: "github",
          calls: 20,
          failures: 4,
          failRate: 20,
          avgMs: 1200,
          p95Ms: 2400,
          avgWaitMs: 0,
        },
      ],
      plugins: [
        {
          id: "dengliu.kubernetes",
          name: "Kubernetes",
          ecosystem: "ideWasm",
          tasksUsed: 6,
          totalTasks: 12,
          totalCalls: 54,
          errors: 1,
          avgLatencyMs: 850,
          activitySharePct: 17.4,
        },
      ],
      otlpConfigured: false,
    };
    const backend: ObservabilityBackend = {
      sessionReport: vi.fn(),
      workspaceReport: vi.fn().mockResolvedValue(wsReport),
      exportOtel: vi
        .fn()
        .mockResolvedValue({ json: "{}", spanCount: 12, truncated: false, pushedToOtlp: false, otlpRejectedSpans: 0 }),
      saveProvenance: vi.fn(),
    };

    render(<WorkspaceObservabilityEditor backend={backend} />);
    await waitFor(() => expect(screen.getByTestId("dead-weight-panel")).toBeTruthy());
    expect(screen.getByText("linear")).toBeTruthy();
    expect(screen.getByText("github: get_pr_diff")).toBeTruthy();
    expect(screen.getByText("Kubernetes")).toBeTruthy();
  });

  it("opens Agent Observability before closing Settings from ObservabilitySettingsPage", async () => {
    let resolveOpen!: () => void;
    const openInput = vi.fn(() => new Promise<void>((resolve) => (resolveOpen = resolve)));
    const previous = maybeEditorService();
    provideEditorService({ openInput } as unknown as EditorService);
    openSettings("agents.observability");
    try {
      render(<ObservabilitySettingsPage />);
      fireEvent.click(screen.getByRole("button", { name: "Open Agent Observability" }));

      expect(openInput).toHaveBeenCalledWith({
        kind: OBSERVABILITY_KIND,
        key: OBSERVABILITY_KEY,
        data: {},
      });
      expect(useSettingsDialog.getState().open).toBe(true);
      resolveOpen();
      await waitFor(() => expect(useSettingsDialog.getState().open).toBe(false));
    } finally {
      closeSettings();
      provideEditorService(previous);
    }
  });
});
