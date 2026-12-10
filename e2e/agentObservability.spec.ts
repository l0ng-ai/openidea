import type {
  AgentEntry,
  AgentMemoryCatalog,
  AgentProvider,
  AgentSkillState,
  AgentTask,
  McpServer,
  SessionObservabilityReport,
  WorkspaceObservabilityReport,
} from "../src/bindings";
import { expect, stubDesktop, stubSettingsWrites, test } from "./fixtures";

const claudeProvider: AgentProvider = {
  id: "claude",
  name: "Claude Code",
  command: "claude",
  program: "claude",
  args: [],
  defaultProgram: "claude",
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: true,
  commandReadOnlyReason: null,
  installed: true,
  env: {},
  commands: [],
  source: { kind: "builtin" },
  config: [
    {
      id: "model",
      category: "model",
      name: "Model",
      description: null,
      current: "claude-sonnet-4.6",
      via: "option",
      values: [{ value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6", description: null }],
    },
  ],
  thoughtLevels: {},
};

const obsTask: AgentTask = {
  id: "obs-e2e-task-1",
  title: "Fix K8s rollout readiness guard",
  provider: "claude",
  status: "ready",
  isolation: "worktree",
  model: "claude-sonnet-4.6",
  cwd: "/dev/acme-api",
  branch: "feat/k8s-rollout-guard",
  base: "main",
  baseCommit: "abc1234",
  error: null,
  createdMs: 1_000,
  updatedMs: 25_000,
  config: claudeProvider.config,
  commands: [],
  usage: { used: 46_800, size: 200_000, cost: { amount: 0.14, currency: "USD" } },
  queue: [],
  mcpOverrides: {},
  skillOverrides: {},
};

const obsEntries: AgentEntry[] = [
  {
    type: "user",
    text: "Run /verify checks, inspect staging pods with Kubernetes plugin tools, and fix readiness.rs.",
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
    id: "t1",
    title: "Load skill: verify",
    kind: "other",
    status: "completed",
    locations: [],
    images: [],
    output: "Loaded verify skill",
    diffs: [],
    startedMs: 2_000,
    endedMs: 2_900,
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
      resultBytes: 220,
    },
  },
  {
    type: "tool",
    id: "t2",
    title: "openidea: dengliu_kubernetes__inspect_resource",
    kind: "other",
    status: "completed",
    locations: [],
    images: [],
    output: "Deployment payments-api ready=2/3",
    diffs: [],
    startedMs: 3_000,
    endedMs: 7_500,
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
      permissionWaitMs: 3_100,
      resultBytes: 11_400,
    },
  },
  {
    type: "tool",
    id: "t3",
    title: "github: get_pr_diff",
    kind: "other",
    status: "failed",
    locations: [],
    images: [],
    output: "GitHub API rate limit exceeded",
    diffs: [],
    startedMs: 7_600,
    endedMs: 9_740,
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
      plugin: { ecosystem: "agentBundle", id: "gh-workflow", name: "GitHub Workflow" },
      confidence: "observed",
      permissionWaitMs: null,
      resultBytes: 400,
    },
  },
  {
    type: "tool",
    id: "t4",
    title: "Read .claude/rules/rust.md",
    kind: "read",
    status: "completed",
    locations: ["/dev/acme-api/.claude/rules/rust.md"],
    images: [],
    output: "Follow idiomatic Rust error handling",
    diffs: [],
    startedMs: 9_800,
    endedMs: 10_100,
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
      resultBytes: 1600,
    },
  },
  {
    type: "agent",
    text: "Updated readiness probe validation and verified staging pod logs via Kubernetes plugin tools.",
  },
];

const sampleMcpServers: McpServer[] = [
  {
    id: "workspace::github",
    name: "github",
    scope: "workspace",
    transport: "http",
    enabled: true,
    command: null,
    args: [],
    env: [],
    url: "https://mcp.github.example",
    headers: [],
    agents: [],
    unapproved: false,
    pluginId: "gh-workflow",
    pluginName: "GitHub Workflow",
  },
  {
    id: "user::linear",
    name: "linear",
    scope: "user",
    transport: "http",
    enabled: true,
    command: null,
    args: [],
    env: [],
    url: "https://mcp.linear.example",
    headers: [],
    agents: [],
    unapproved: false,
  },
];

const sampleSkills: AgentSkillState[] = [
  {
    skill: {
      name: "verify",
      description: "Verify desktop UI changes",
      source: "workspace",
      alsoIn: [],
      path: "/dev/acme-api/.agents/skills/verify",
      valid: true,
      warnings: [],
      userInvocable: true,
      disableModelInvocation: false,
      contextFork: false,
      paths: [],
    },
    mode: "auto",
    origin: "none",
  },
  {
    skill: {
      name: "dogfood",
      description: "Build and deploy dogfood build",
      source: "workspace",
      alsoIn: [],
      path: "/dev/acme-api/.agents/skills/dogfood",
      valid: true,
      warnings: [],
      userInvocable: true,
      disableModelInvocation: false,
      contextFork: false,
      paths: [],
    },
    mode: "auto",
    origin: "none",
  },
];

const sampleMemories: AgentMemoryCatalog = {
  entries: [
    {
      id: "workspace::AGENTS.md",
      title: "AGENTS.md",
      description: "Workspace instructions",
      kind: "instruction",
      source: "workspace",
      alsoIn: [],
      path: "/dev/acme-api/AGENTS.md",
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
      description: "Rust error rules",
      kind: "rule",
      source: "claudeWorkspace",
      alsoIn: [],
      path: "/dev/acme-api/.claude/rules/rust.md",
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
};

async function setupHarness(page: import("@playwright/test").Page) {
  await stubDesktop(page);
  await stubSettingsWrites(page);

  await page.evaluate(
    async ({ claudeProvider, obsTask, obsEntries, sampleMcpServers, sampleSkills, sampleMemories }) => {
      const storePath = "/src/features/agents/store.ts";
      const obsModelPath = "/src/features/agents/observabilityModel.ts";
      const mcpModelPath = "/src/features/agents/mcpModel.ts";
      const skillsModelPath = "/src/features/agents/skillsModel.ts";
      const memoryModelPath = "/src/features/agents/memoryModel.ts";
      const store = await import(/* @vite-ignore */ storePath);
      const obsModel = await import(/* @vite-ignore */ obsModelPath);
      const mcpModel = await import(/* @vite-ignore */ mcpModelPath);
      const skillsModel = await import(/* @vite-ignore */ skillsModelPath);
      const memoryModel = await import(/* @vite-ignore */ memoryModelPath);

      const currentTask: AgentTask = structuredClone(obsTask);
      mcpModel.useMcpCatalog.setState({ servers: sampleMcpServers, sources: [], loaded: true });
      skillsModel.useSkillsCatalog.setState({ skills: sampleSkills, loaded: true });
      memoryModel.useMemoryCatalog.setState({ catalog: sampleMemories, loaded: true });

      const handlers = window.__ipc.handlers;
      handlers.agent_subscribe = () => [currentTask];
      handlers.agent_providers = () => [claudeProvider];
      handlers.agent_entries = () => obsEntries;
      handlers.agent_changes = () => [];
      handlers.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
      handlers.agent_commands = () => [];
      handlers.agent_mcp_list = () => sampleMcpServers;
      handlers.agent_mcp_discover_sources = () => [];
      handlers.agent_skills_list = () => sampleSkills;
      handlers.agent_memory_list = () => sampleMemories;
      handlers.agent_set_mcp_overrides = (args) => {
        const overrides = (args.overrides ?? {}) as Record<string, boolean>;
        currentTask.mcpOverrides = { ...overrides };
        store.useAgents.setState((s: { tasks: Map<string, AgentTask> }) => {
          const next = new Map(s.tasks);
          next.set(currentTask.id, structuredClone(currentTask));
          return { tasks: next };
        });
        return currentTask;
      };
      handlers.agent_session_observability = (args): SessionObservabilityReport =>
        obsModel.deriveLocalSessionReport(currentTask, obsEntries, args.scope as never, {
          mcpServers: sampleMcpServers,
          skills: sampleSkills,
          memories: sampleMemories,
        });
      handlers.agent_workspace_observability = (args): WorkspaceObservabilityReport => {
        const filter = (args.filter ?? { range: "days7", kind: "all" }) as {
          range: "days7" | "days30" | "all";
          kind: "all" | "interactive" | "swarm" | "automation";
        };
        return {
          range: filter.range,
          kind: filter.kind,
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
          reclaimableSchemaTokens: 3220,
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
            {
              id: "dogfood",
              name: "dogfood",
              kind: "skill",
              attachedTasks: 12,
              estTokensPerTurn: 420,
              disableTarget: "dogfood",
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
            {
              key: "openidea:dengliu_kubernetes__inspect_resource",
              displayName: "openidea: dengliu_kubernetes__inspect_resource",
              category: "mcp",
              server: "openidea",
              calls: 42,
              failures: 1,
              failRate: 2.4,
              avgMs: 920,
              p95Ms: 1850,
              avgWaitMs: 480,
            },
          ],
          plugins: [
            {
              id: "openidea",
              name: "OpenIDEA Core MCP",
              ecosystem: "ideCore",
              tasksUsed: 11,
              totalTasks: 12,
              totalCalls: 120,
              errors: 1,
              avgLatencyMs: 410,
              activitySharePct: 38.7,
            },
            {
              id: "dengliu.kubernetes",
              name: "Kubernetes",
              ecosystem: "ideWasm",
              tasksUsed: 6,
              totalTasks: 12,
              totalCalls: 54,
              errors: 1,
              avgLatencyMs: 920,
              activitySharePct: 17.4,
            },
            {
              id: "gh-workflow",
              name: "GitHub Workflow",
              ecosystem: "agentBundle",
              tasksUsed: 8,
              totalTasks: 12,
              totalCalls: 45,
              errors: 4,
              avgLatencyMs: 1520,
              activitySharePct: 14.5,
            },
          ],
          otlpConfigured: false,
          otlpAutoExport: false,
        };
      };
      handlers.agent_observability_export_otel = () => ({
        json: '{"resourceSpans":[]}',
        spanCount: 5,
        truncated: false,
        pushedToOtlp: false,
      });
      handlers.vcs_branch_info = () => ({ head: "main" });
      handlers.vcs_branches = () => [{ name: "main", remote: false, current: true }];
      handlers.vcs_remotes = () => [];
      handlers.agent_set_unread = () => null;

      await store.connect();
      store.openTask(currentTask.id);
    },
    { claudeProvider, obsTask, obsEntries, sampleMcpServers, sampleSkills, sampleMemories },
  );
}

test("session usage inspector and workspace observability render cleanly in Light and Dark", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  await setupHarness(page);

  // Level 0: Usage pill in SessionHeader + attribution chips on ProcessRun
  const usageToggle = page.getByTestId("session-usage-toggle");
  await expect(usageToggle).toBeVisible();
  await expect(usageToggle).toContainText("4");

  // Capture "before" session view (inspector closed) when requested via env
  const shotDir = process.env.OBSERVABILITY_SHOT_DIR;
  if (shotDir) {
    await page.screenshot({ path: `${shotDir}/before-session-light.png`, animations: "disabled" });
  }

  // Open Level 1 Session Usage & Trace Inspector
  await usageToggle.click();
  const inspector = page.getByTestId("session-usage-inspector");
  await expect(inspector).toBeVisible();
  await expect(page.getByTestId("usage-mcp-table")).toBeVisible();
  await expect(page.getByTestId("usage-waterfall")).toBeVisible();
  await expect(inspector).toContainText("dengliu_kubernetes__inspect_resource");
  await expect(inspector).toContainText("linear");

  if (shotDir) {
    await page.screenshot({ path: `${shotDir}/after-session-light.png`, animations: "disabled" });
  }

  // Switch to Memory facet & Dark theme and verify LoadedOnly vs Observed separation
  await inspector.getByRole("tab", { name: /Memory/i }).click();
  await expect(page.getByTestId("usage-memory-table")).toBeVisible();
  await expect(inspector).toContainText("AGENTS.md");
  await expect(inspector).toContainText("LoadedOnly");
  await expect(inspector).toContainText("rust.md");

  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  if (shotDir) {
    await page.screenshot({ path: `${shotDir}/after-session-dark.png`, animations: "disabled" });
  }

  // Switch to Plugins facet and verify unified IDE WASM + Agent Bundle rollup
  await inspector.getByRole("tab", { name: /Plugins/i }).click();
  await expect(page.getByTestId("usage-plugins-table")).toBeVisible();
  await expect(inspector).toContainText("Kubernetes");
  await expect(inspector).toContainText("GitHub Workflow");

  // Open Level 2 Workspace Agent Observability editor tab via action
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const actions = await import(/* @vite-ignore */ actionsPath);
    await actions.executeAction("agents.openObservability");
  });
  const wsEditor = page.getByTestId("workspace-observability-editor");
  await expect(wsEditor).toBeVisible();
  await expect(page.getByTestId("dead-weight-panel")).toContainText("linear");
  await expect(page.getByTestId("hotspots-panel")).toContainText("github: get_pr_diff");
  await expect(page.getByTestId("workspace-plugins-panel")).toContainText("Kubernetes");

  if (shotDir) {
    await page.screenshot({ path: `${shotDir}/after-workspace-light.png`, animations: "disabled" });
  }
});
