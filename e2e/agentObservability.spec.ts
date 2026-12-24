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
    text: "/verify inspect staging pods with Kubernetes plugin tools and fix readiness.rs.",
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
  { type: "error", message: "Falling back from WebSockets to HTTPS transport" },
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

async function setupHarness(
  page: import("@playwright/test").Page,
  session: { task: AgentTask; entries: AgentEntry[]; providers: AgentProvider[] } = {
    task: obsTask,
    entries: obsEntries,
    providers: [claudeProvider],
  },
) {
  await stubDesktop(page);
  await stubSettingsWrites(page);

  await page.evaluate(
    async ({ providers, obsTask, obsEntries, sampleMcpServers, sampleSkills, sampleMemories }) => {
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
      handlers.agent_providers = () => providers;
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
        };
      };
      handlers.agent_observability_export_otel = () => ({
        json: '{"resourceSpans":[]}',
        spanCount: 5,
        truncated: false,
        pushedToOtlp: false,
        otlpRejectedSpans: 0,
      });
      handlers.vcs_branch_info = () => ({ head: "main" });
      handlers.vcs_branches = () => [{ name: "main", remote: false, current: true }];
      handlers.vcs_remotes = () => [];
      handlers.agent_set_unread = () => null;

      await store.connect();
      store.openTask(currentTask.id);
    },
    {
      providers: session.providers,
      obsTask: session.task,
      obsEntries: session.entries,
      sampleMcpServers,
      sampleSkills,
      sampleMemories,
    },
  );
}

test("session usage inspector and workspace observability render cleanly in Light and Dark", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  await setupHarness(page);

  // Session usage stays in the toolbar tooltip, with per-run links in the summary.
  const usageToggle = page.getByTestId("session-usage-toggle");
  await expect(usageToggle).toBeVisible();
  await expect(usageToggle).toHaveAttribute("data-tooltip", /4 calls/);
  const failure = page.getByRole("button", { name: "1 failed" });
  await expect(failure).toHaveAttribute("data-tooltip", /get_pr_diff.*2.1s.*rate limit/);
  const mcp = page.getByRole("button", { name: "github ×1" });
  await expect(mcp).toBeVisible();
  await mcp.hover();
  await expect(mcp).toHaveCSS("cursor", "default");
  const skill = page.getByRole("button", { name: "Skill: verify" });
  const memory = page.getByRole("button", { name: "1 memory read" });
  await expect(skill).toBeVisible();
  await expect(memory).toBeVisible();

  // Capture "before" session view (inspector closed) when requested via env
  const shotDir = process.env.OBSERVABILITY_SHOT_DIR;
  if (shotDir) {
    await page.screenshot({ path: `${shotDir}/before-session-light.png`, animations: "disabled" });
  }

  // A transport warning splits the process rows, but both runs belong to one trace.
  const trace = page.getByRole("button", { name: "View Trace", exact: true });
  await expect(trace).toHaveCount(1);
  await expect(trace.locator("xpath=ancestor::summary")).toHaveCount(0);
  await trace.click();
  const inspector = page.getByTestId("session-usage-inspector");
  await expect(inspector).toBeVisible();
  await expect(usageToggle).not.toBeVisible();
  await expect(inspector).toContainText("Turn 1");
  const timeline = page.getByTestId("usage-waterfall");
  await expect(timeline).toBeVisible();
  await expect(timeline).toContainText("inspect_resource");
  await expect(timeline).toContainText("get_pr_diff");
  const span = timeline.getByRole("button", { name: /get_pr_diff/ });
  await span.hover();
  await expect(span).toHaveCSS("cursor", "default");
  if (shotDir) {
    await page.screenshot({ path: `${shotDir}/trace-light.png`, animations: "disabled" });
  }
  await page.setViewportSize({ width: 740, height: 680 });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await expect.poll(() => timeline.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  if (shotDir) {
    await page.screenshot({ path: `${shotDir}/trace-dark-narrow.png`, animations: "disabled" });
  }
  const scope = inspector.getByRole("button", { name: "Observability scope" });
  await scope.click();
  await page.getByRole("option", { name: "Whole Session" }).click();
  await expect(scope).toHaveText("Whole Session");
  await timeline.getByRole("button", { name: /get_pr_diff/ }).click();
  await expect(usageToggle).toBeVisible();
  await expect(failure).toBeVisible();
  await expect(mcp).not.toBeVisible();
  await expect(page.locator('details[open] [data-entry-index="4"]')).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 860 });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  const sessionTab = page.getByRole("tab", { name: /^Fix K8s rollout/ });
  await failure.click();
  await expect(timeline.getByRole("button", { name: /get_pr_diff/ })).toBeFocused();
  await sessionTab.click();
  await skill.click();
  await expect(page.getByTestId("usage-skills-table")).toBeVisible();
  await sessionTab.click();
  await memory.click();
  await expect(page.getByTestId("usage-memory-table")).toBeVisible();
  await sessionTab.click();
  await mcp.click();
  await expect(page.getByTestId("usage-mcp-table")).toBeVisible();
  await expect(scope).toHaveText("Turn 1");
  await sessionTab.click();
  await usageToggle.click();
  await expect(inspector).toContainText("Whole Session");
  await expect(page.getByRole("tab", { name: /Usage: Fix K8s/ })).toHaveCount(1);
  await expect(page.getByTestId("usage-mcp-table")).toBeVisible();
  await expect(page.getByTestId("usage-kpi-strip")).toContainText("Total Tokens4.7kin 3.2k · cached 800 · out 1.5k");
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
  await expect(inspector.getByRole("cell", { name: "IDE WASM" }).first()).toHaveCSS("cursor", "default");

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

  const range = wsEditor.getByRole("button", { name: "Time range" });
  await range.hover();
  await expect(range).toHaveCSS("cursor", "default");
  await range.click();
  await page.getByRole("option", { name: "Last 30 days" }).click();
  await expect(range).toHaveText("Last 30 days");
  const taskKind = wsEditor.getByRole("button", { name: "Task kind" });
  await taskKind.press("Enter");
  await page.getByRole("option", { name: "Interactive" }).click();
  await expect(taskKind).toHaveText("Interactive");

  const left = page.getByTestId("dead-weight-panel");
  const right = page.getByTestId("hotspots-panel");
  await page.setViewportSize({ width: 1900, height: 880 });
  await expect
    .poll(() => right.evaluate((el) => el.getBoundingClientRect().right))
    .toBeCloseTo(await wsEditor.evaluate((el) => el.getBoundingClientRect().right), 0);
  await expect
    .poll(() => right.evaluate((el) => el.getBoundingClientRect().top))
    .toBe(await left.evaluate((el) => el.getBoundingClientRect().top));
  await page.setViewportSize({ width: 760, height: 680 });
  await expect
    .poll(() => right.evaluate((el) => el.getBoundingClientRect().top))
    .toBeGreaterThan(await left.evaluate((el) => el.getBoundingClientRect().top));
  await expect.poll(() => wsEditor.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  if (shotDir) {
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: `${shotDir}/workspace-narrow.png`, animations: "disabled" });
  }
});

test("the Changes facet attributes each changed file to its turns and agents", async ({ workbench: page }) => {
  const userTurn = (
    text: string,
    sentMs: number,
    doneMs: number,
    turnDiffs: Array<{ path: string; added: number; removed: number; afterToolId: string }> = [],
  ): AgentEntry => ({
    type: "user",
    turnDiffs,
    text,
    attachments: [],
    images: [],
    sentMs,
    doneMs,
    steered: false,
    recovery: null,
    retryAttempt: null,
    turnTokens: null,
  });
  const edit = (
    id: string,
    status: "completed" | "failed",
    startedMs: number,
    diffs: Array<{ path: string; added: number; removed: number }>,
  ): AgentEntry => ({
    type: "tool",
    id,
    title: `Edit ${diffs[0]?.path.split("/").pop() ?? ""}`,
    kind: "edit",
    status,
    locations: diffs.map((d) => d.path),
    images: [],
    output: status === "failed" ? "old_string not found" : null,
    diffs,
    startedMs,
    endedMs: startedMs + 300,
    command: null,
    description: null,
    attribution: null,
  });
  const entries: AgentEntry[] = [
    userTurn("Harden the readiness probe and add a timeout setting.", 1_000, 9_000),
    edit("e1", "completed", 2_000, [{ path: "/dev/acme-api/src/probe/readiness.rs", added: 24, removed: 6 }]),
    edit("e2", "completed", 3_000, [{ path: "/dev/acme-api/src/probe/mod.rs", added: 3, removed: 1 }]),
    edit("e3", "failed", 4_000, [{ path: "/dev/acme-api/src/main.rs", added: 8, removed: 8 }]),
    edit("e4", "completed", 5_000, [{ path: "/dev/acme-api/config/default.toml", added: 2, removed: 0 }]),
    // `cargo test` rewrote the lockfile: the working copy changed without an edit event.
    userTurn("Cover the timeout path with a test.", 10_000, 18_000, [
      { path: "/dev/acme-api/Cargo.lock", added: 3, removed: 1, afterToolId: "e6" },
    ]),
    edit("e5", "completed", 11_000, [{ path: "/dev/acme-api/src/probe/readiness.rs", added: 9, removed: 2 }]),
    edit("e6", "completed", 12_000, [{ path: "/dev/acme-api/tests/readiness_timeout.rs", added: 41, removed: 0 }]),
  ];
  // Codex wrote the first turn (entries 0..4), then the task was handed to Claude Code.
  const task: AgentTask = { ...obsTask, previousAgents: [{ provider: "codex", endEntry: 5 }] };
  const codexProvider: AgentProvider = { ...claudeProvider, id: "codex", name: "Codex", command: "codex" };

  await page.setViewportSize({ width: 1440, height: 860 });
  await setupHarness(page, { task, entries, providers: [claudeProvider, codexProvider] });

  await page.getByTestId("session-usage-toggle").click();
  const inspector = page.getByTestId("session-usage-inspector");
  await inspector.getByRole("tab", { name: /Changes/i }).click();
  const table = page.getByTestId("usage-changes-table");
  await expect(table).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(6);
  const readiness = table.getByRole("row").filter({ hasText: "src/probe/readiness.rs" });
  await expect(readiness).toContainText("+33");
  await expect(readiness).toContainText("T1, T2");
  await expect(readiness).toContainText("Codex");
  await expect(readiness).toContainText("Claude Code");
  await expect(table).not.toContainText("src/main.rs");
  const lockfile = table.getByRole("row").filter({ hasText: "Cargo.lock" });
  await expect(lockfile).toContainText("Changed outside an edit");
  await expect(lockfile).toContainText("T2");
  await expect(readiness).not.toContainText("Changed outside an edit");

  const shotDir = process.env.OBSERVABILITY_SHOT_DIR;
  if (shotDir) await page.screenshot({ path: `${shotDir}/changes-light.png`, animations: "disabled" });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  if (shotDir) await page.screenshot({ path: `${shotDir}/changes-dark.png`, animations: "disabled" });

  await inspector.getByRole("button", { name: "Observability scope" }).click();
  await page.getByRole("option", { name: "Turn 1" }).click();
  await expect(table.getByRole("row")).toHaveCount(4);
  if (shotDir) await page.screenshot({ path: `${shotDir}/changes-turn1-dark.png`, animations: "disabled" });
});

test("AI provenance auto-save is set per project in Observability settings", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("textbox", { name: "Search settings" }).fill("Observability");
  await dialog.getByRole("treeitem", { name: "Observability", exact: true }).click();

  const toggle = dialog.getByRole("checkbox", { name: "Save AI provenance after every turn", exact: true });
  const folder = dialog.getByRole("textbox", { name: "AI provenance folder", exact: true });
  await expect(toggle).not.toBeChecked();
  await folder.fill("docs/ai-provenance");
  await toggle.check();
  await expect(toggle).toBeChecked();
  await expect(folder).toHaveValue("docs/ai-provenance");

  const shotDir = process.env.OBSERVABILITY_SHOT_DIR;
  if (shotDir) await page.screenshot({ path: `${shotDir}/settings-light.png`, animations: "disabled" });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  if (shotDir) await page.screenshot({ path: `${shotDir}/settings-dark.png`, animations: "disabled" });
});
