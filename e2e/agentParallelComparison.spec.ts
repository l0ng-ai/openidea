import path from "node:path";
import type { AgentEntry, AgentModelCatalog, AgentProvider, AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const modelOpt = (values: [string, string][], current: string) => ({
  id: "model",
  name: "Model",
  category: "model",
  description: null,
  current,
  via: "option" as const,
  values: values.map(([value, name]) => ({ value, name, description: null })),
});

const effortOpt = (current: string) => ({
  id: "effort",
  name: "Effort",
  category: "thought_level",
  description: null,
  current,
  via: "option" as const,
  values: [
    { value: "medium", name: "Medium", description: null },
    { value: "high", name: "High", description: null },
  ],
});

const providers: AgentProvider[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude-agent-acp",
    program: "claude-agent-acp",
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
    config: [
      modelOpt(
        [
          ["claude-sonnet-4-6", "Claude Sonnet 4.6"],
          ["claude-opus-4-6", "Claude Opus 4.6"],
        ],
        "claude-sonnet-4-6",
      ),
      effortOpt("high"),
    ],
    thoughtLevels: {},
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex-acp",
    program: "codex-acp",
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
    config: [
      modelOpt(
        [
          ["gpt-5.4", "GPT-5.4"],
          ["gpt-5.3-codex", "GPT-5.3-Codex"],
        ],
        "gpt-5.4",
      ),
      effortOpt("high"),
    ],
    thoughtLevels: {},
  },
];

const catalogs: [string, AgentModelCatalog][] = providers.map((p) => [
  p.id,
  {
    provider: p.id,
    config: p.config ?? [],
    thoughtLevels: p.thoughtLevels ?? {},
    refreshing: false,
    refreshedAtMs: 1_000,
    retryAtMs: null,
    error: null,
  },
]);

const batchId = "batch-rate-limiter";
const batchTitle = "Implement sliding-window rate limiter middleware";
const baseTime = Date.now() - 120_000;

const attempts: AgentTask[] = [
  {
    projectRoot: "/dev/acme-api",
    id: "att-1",
    title: batchTitle,
    provider: "claude",
    status: "ready",
    isolation: "worktree",
    model: "Claude Sonnet 4.6",
    cwd: "/dev/acme-api/.worktrees/att-1",
    branch: "agent/rate-limiter-claude-sonnet-4-6",
    base: "main",
    baseCommit: "abc1234",
    error: null,
    createdMs: baseTime,
    updatedMs: baseTime + 41_000,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    stats: { tokens: { input: 14_200, cached: 0, output: 2_600 }, compressions: 0 },
    applied: true,
    batch: {
      id: batchId,
      role: "attempt",
      index: 0,
      count: 3,
      label: "Claude Sonnet 4.6",
    },
  },
  {
    projectRoot: "/dev/acme-api",
    id: "att-2",
    title: batchTitle,
    provider: "codex",
    status: "ready",
    isolation: "worktree",
    model: "GPT-5.4",
    cwd: "/dev/acme-api/.worktrees/att-2",
    branch: "agent/rate-limiter-gpt-5-4-1",
    base: "main",
    baseCommit: "abc1234",
    error: null,
    createdMs: baseTime,
    updatedMs: baseTime + 54_000,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    stats: { tokens: { input: 21_400, cached: 0, output: 3_100 }, compressions: 0 },
    applied: false,
    batch: {
      id: batchId,
      role: "attempt",
      index: 1,
      count: 3,
      label: "GPT-5.4 · #1",
    },
  },
  {
    projectRoot: "/dev/acme-api",
    id: "att-3",
    title: batchTitle,
    provider: "codex",
    status: "ready",
    isolation: "worktree",
    model: "GPT-5.4",
    cwd: "/dev/acme-api/.worktrees/att-3",
    branch: "agent/rate-limiter-gpt-5-4-2",
    base: "main",
    baseCommit: "abc1234",
    error: null,
    createdMs: baseTime,
    updatedMs: baseTime + 48_000,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    stats: { tokens: { input: 18_900, cached: 0, output: 2_800 }, compressions: 0 },
    applied: false,
    batch: {
      id: batchId,
      role: "attempt",
      index: 2,
      count: 3,
      label: "GPT-5.4 · #2",
    },
  },
];

const judgeTask: AgentTask = {
  projectRoot: "/dev/acme-api",
  id: "judge-1",
  title: `${batchTitle} (Judge)`,
  provider: "claude",
  status: "ready",
  isolation: "local",
  model: "Claude Opus 4.6",
  cwd: "/dev/acme-api",
  branch: "main",
  base: "main",
  baseCommit: "abc1234",
  error: null,
  createdMs: baseTime + 55_000,
  updatedMs: baseTime + 73_000,
  config: [],
  commands: [],
  usage: null,
  queue: [],
  stats: { tokens: { input: 9_800, cached: 0, output: 1_400 }, compressions: 0 },
  batch: {
    id: batchId,
    role: "judge",
    index: 0,
    count: 3,
    label: "Judge · Claude Opus 4.6",
  },
};

const scorecardText = `Evaluated all three worktree implementations against the base commit.

\`\`\`openidea-judge-scorecard
{
  "recommendedAttempt": 1,
  "headline": "Attempt #1 (Claude Sonnet 4.6) is recommended",
  "summary": "Uses monotonic sliding-window buckets with bounded per-key cleanup, adds Retry-After headers, and covers burst + expiry edge cases.",
  "attempts": [
    {
      "attempt": 1,
      "solution": "Monotonic sliding-window counter middleware with automatic idle-key eviction.",
      "comparison": "Cleanest separation from router state and zero race conditions under concurrent bursts.",
      "validation": "Ran cargo test -p acme-api rate_limit (8 passed) and clippy.",
      "codeQuality": "Idiomatic error types and zero allocations on the allowed fast path.",
      "checks": { "tests": "passed", "build": "passed", "lint": "passed" }
    },
    {
      "attempt": 2,
      "solution": "Fixed-window token bucket stored in an RwLock map.",
      "comparison": "Simpler, but allows 2x boundary bursts at window rollover.",
      "validation": "Unit tests pass (5 passed); boundary burst case not covered.",
      "codeQuality": "Readable implementation, unbounded key map.",
      "checks": { "tests": "passed", "build": "passed", "lint": "notRun" }
    },
    {
      "attempt": 3,
      "solution": "Per-IP ring buffer of request timestamps.",
      "comparison": "Accurate windowing, but higher memory per client and lint warning on unused helper.",
      "validation": "Tests pass (6 passed); one unused function warning.",
      "codeQuality": "Clear structure with minor dead-code warning.",
      "checks": { "tests": "passed", "build": "passed", "lint": "failed" }
    }
  ]
}
\`\`\``;

const entriesByTask: [string, AgentEntry[]][] = [
  [
    "att-1",
    [
      { type: "user", text: batchTitle, attachments: [], sentMs: baseTime, doneMs: baseTime + 38_000 },
      {
        type: "agent",
        text: "Implemented sliding-window rate limiting in `src/middleware/rate_limit.rs` with bounded bucket eviction, `Retry-After` headers, and 8 unit tests covering burst boundaries.",
      },
    ],
  ],
  [
    "att-2",
    [
      { type: "user", text: batchTitle, attachments: [], sentMs: baseTime, doneMs: baseTime + 51_000 },
      {
        type: "agent",
        text: "Added a token-bucket middleware in `src/middleware/rate_limit.rs` wired into the router stack with 5 unit tests.",
      },
    ],
  ],
  [
    "att-3",
    [
      { type: "user", text: batchTitle, attachments: [], sentMs: baseTime, doneMs: baseTime + 45_000 },
      {
        type: "agent",
        text: "Built a timestamp ring-buffer limiter in `src/middleware/rate_limit.rs` and verified concurrent request handling.",
      },
    ],
  ],
  [
    "judge-1",
    [
      {
        type: "user",
        text: "Evaluate parallel attempts",
        attachments: [],
        sentMs: baseTime + 55_000,
        doneMs: baseTime + 73_000,
      },
      { type: "agent", text: scorecardText },
    ],
  ],
];

const screenshotDir = process.env.PR_SCREENSHOT_DIR;

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: Compare Models popover configures multi-attempt worktree run and renders Parallel Comparison grid + scorecard`, async ({
    workbench: page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.evaluate(
      async ({ providers, catalogs, theme }) => {
        const storePath = "/src/features/agents/store.ts";
        const themePath = "/src/workbench/theme.ts";
        const vcsPath = "/src/features/vcs/store.ts";
        const ipcPath = "/src/platform/ipc.ts";
        const store = await import(storePath);
        const { useVcs } = await import(vcsPath);
        const { commands } = await import(ipcPath);
        await (await import(themePath)).setTheme(theme);

        commands.agentChanges = async (taskId: string) => ({
          status: "ok",
          data:
            taskId === "att-1"
              ? [
                  { path: "src/middleware/rate_limit.rs", kind: "added", added: 84, removed: 0 },
                  { path: "src/router.rs", kind: "modified", added: 12, removed: 3 },
                ]
              : taskId === "att-2"
                ? [{ path: "src/middleware/rate_limit.rs", kind: "added", added: 61, removed: 0 }]
                : [{ path: "src/middleware/rate_limit.rs", kind: "added", added: 73, removed: 0 }],
        });
        commands.agentGroupedChanges = async (taskId: string) => ({
          status: "ok",
          data: {
            uncommitted:
              taskId === "att-1"
                ? [
                    { path: "src/middleware/rate_limit.rs", kind: "added", added: 84, removed: 0 },
                    { path: "src/router.rs", kind: "modified", added: 12, removed: 3 },
                  ]
                : taskId === "att-2"
                  ? [{ path: "src/middleware/rate_limit.rs", kind: "added", added: 61, removed: 0 }]
                  : [{ path: "src/middleware/rate_limit.rs", kind: "added", added: 73, removed: 0 }],
            commits: [],
          },
        });
        commands.agentBranches = async () => ({
          status: "ok",
          data: { current: "main", branches: ["main"] },
        });

        useVcs.setState({
          repos: [
            {
              root: "/dev/acme-api",
              vcs: "git",
              head: "main",
              ahead: 0,
              behind: 0,
              state: "clean",
            },
          ] as never,
        });

        store.useAgents.setState({
          connected: true,
          loaded: true,
          error: null,
          providers,
          modelCatalogs: new Map(catalogs),
          tasks: new Map(),
          entries: new Map(),
          changes: new Map(),
          groupedChanges: new Map(),
          sessionLocation: "editor",
          draft: {
            ...store.useAgents.getState().draft,
            provider: "claude",
            isolation: "local",
            compareTargets: [],
            compareJudge: null,
            compareIsolationChosen: false,
          },
        });
        store.openHome();
      },
      { providers, catalogs, theme },
    );

    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByRole("textbox", { name: "Message" }).click();
    await page.keyboard.type(batchTitle);

    await page.getByRole("button", { name: "Add Context" }).click();
    await page.getByRole("menuitem", { name: "Compare Models…" }).click();
    const dialog = page.getByRole("dialog", { name: "Compare Models" });
    await expect(dialog).toBeVisible();

    // Active draft model (Claude Sonnet 4.6) is pre-seeded; add GPT-5.4 twice + Judge.
    await expect(dialog.getByRole("checkbox", { name: /Claude Sonnet 4\.6/ })).toBeChecked();
    await dialog.getByRole("checkbox", { name: /GPT-5\.4/ }).click();
    await dialog.getByRole("button", { name: "Add another attempt" }).nth(1).click();
    await dialog.getByRole("button", { name: "Configure Judge" }).click();

    await expect(dialog.getByText("3 / 8")).toBeVisible();
    await expect(page.getByRole("button", { name: "Isolation" })).toContainText(/Worktree/i);

    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `compare-popover-${theme}.png`),
        animations: "disabled",
      });
    } else {
      await dialog.screenshot({
        path: testInfo.outputPath(`compare-popover-${theme}.png`),
        animations: "disabled",
      });
    }

    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: /3 Models/i })).toBeVisible();
    await expect(page.getByRole("button", { name: "Run 3 Attempts" })).toBeVisible();

    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `composer-ready-${theme}.png`),
        animations: "disabled",
      });
    }

    // Hide the left Project pane and open the right Agents tool window so all 3 attempt tiles + sidebar tree show side by side.
    await page.getByRole("region", { name: "Project" }).getByRole("button", { name: "Hide" }).click();
    await page.getByRole("toolbar", { name: "Right tool windows" }).getByRole("button", { name: "Agents" }).click();

    // Open the populated 3-attempt comparison with Judge scorecard + Agents tool window.
    await page.evaluate(
      async ({ attempts, judgeTask, entriesByTask, batchId, batchTitle }) => {
        const storePath = "/src/features/agents/store.ts";
        const store = await import(storePath);
        const allTasks = [...attempts, judgeTask];
        store.useAgents.setState({
          tasks: new Map(allTasks.map((t) => [t.id, t])),
          entries: new Map(entriesByTask),
          changes: new Map([
            [
              "att-1",
              [
                { path: "src/middleware/rate_limit.rs", kind: "added", added: 84, removed: 0 },
                { path: "src/router.rs", kind: "modified", added: 12, removed: 3 },
              ],
            ],
            ["att-2", [{ path: "src/middleware/rate_limit.rs", kind: "added", added: 61, removed: 0 }]],
            ["att-3", [{ path: "src/middleware/rate_limit.rs", kind: "added", added: 73, removed: 0 }]],
          ]),
        });
        store.openComparison(batchId, batchTitle);
      },
      { attempts, judgeTask, entriesByTask, batchId, batchTitle },
    );

    const tablist = page.getByRole("tablist", { name: "Comparison view" });
    await expect(tablist).toBeVisible();
    await expect(page.getByText("Accepted").first()).toBeVisible();
    await expect(page.getByText("+96")).toBeVisible();

    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `comparison-grid-${theme}.png`),
        animations: "disabled",
      });
    }

    await tablist.getByRole("tab", { name: /Scorecard/ }).click();
    await expect(page.getByText("Recommended").first()).toBeVisible();
    await expect(page.getByText("Attempt #1 (Claude Sonnet 4.6) is recommended")).toBeVisible();
    await expect(page.getByText("Monotonic sliding-window counter middleware", { exact: false })).toBeVisible();

    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `comparison-scorecard-${theme}.png`),
        animations: "disabled",
      });
      // Also verify narrow viewport layout (980x800 with Agents tool window open).
      await page.setViewportSize({ width: 980, height: 800 });
      await tablist.getByRole("tab", { name: /Grid/ }).click();
      await expect(page.getByText("Accepted").first()).toBeVisible();
      await page.screenshot({
        path: path.join(screenshotDir, `comparison-narrow-${theme}.png`),
        animations: "disabled",
      });
    } else {
      await page.screenshot({
        path: testInfo.outputPath(`comparison-scorecard-${theme}.png`),
        animations: "disabled",
      });
    }

    // Rename the model comparison from the Agents sidebar comparison row context menu.
    await page.evaluate(
      async ({ batchId }) => {
        const ipcPath = "/src/platform/ipc.ts";
        const storePath = "/src/features/agents/store.ts";
        const editorPath = "/src/workbench/contributions/editor.ts";
        const { commands } = await import(ipcPath);
        const store = await import(storePath);
        const { notifyTabTitlesChanged } = await import(editorPath);
        commands.agentRenameBatch = async (id: string, nextTitle: string) => {
          if (id !== batchId) {
            return {
              status: "error" as const,
              error: { kind: "notFound" as const, message: `no comparison batch ${id}` },
            };
          }
          const trimmed = nextTitle.trim();
          if (trimmed) {
            const tasks = new Map<string, AgentTask>(store.useAgents.getState().tasks);
            for (const [k, t] of tasks) {
              if (t.batch?.id !== id) continue;
              tasks.set(k, {
                ...t,
                title: t.batch.role === "judge" ? `Judge: ${trimmed}` : trimmed,
              });
            }
            store.useAgents.setState({ tasks });
            notifyTabTitlesChanged();
          }
          return { status: "ok" as const, data: null };
        };
      },
      { batchId },
    );

    const agentsTree = page.getByRole("tree", { name: "Agent tasks" });
    const comparisonRow = agentsTree.getByRole("treeitem", { name: batchTitle });
    await comparisonRow.click({ button: "right" });
    const renameMenuItem = page.getByRole("menuitem", { name: "Rename…" });
    await expect(renameMenuItem).toBeVisible();
    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `comparison-rename-menu-${theme}.png`),
        animations: "disabled",
      });
    }
    await renameMenuItem.click();

    const renameDialog = page.getByRole("dialog", { name: "Rename Model Comparison" });
    await expect(renameDialog).toBeVisible();
    const renameInput = renameDialog.getByRole("textbox");
    await expect(renameInput).toHaveValue(batchTitle);
    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `comparison-rename-dialog-${theme}.png`),
        animations: "disabled",
      });
    }
    await renameInput.fill("Rate limiter benchmark");
    await renameDialog.getByRole("button", { name: "Rename" }).click();
    await expect(renameDialog).toBeHidden();

    await expect(agentsTree.getByRole("treeitem", { name: "Rate limiter benchmark" })).toBeVisible();
    await expect(page.getByTestId("comparison-header")).toContainText("Rate limiter benchmark");
    await expect(page.getByRole("tab", { name: "Compare: Rate limiter benchmark" })).toBeVisible();
    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `comparison-renamed-${theme}.png`),
        animations: "disabled",
      });
    }

    // Also rename inline from the Model Comparison editor tab context menu.
    await page.getByRole("tab", { name: "Compare: Rate limiter benchmark" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    const tabRenameInput = page.getByRole("textbox", { name: "New name" });
    await expect(tabRenameInput).toHaveValue("Rate limiter benchmark");
    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `comparison-tab-inline-rename-${theme}.png`),
        animations: "disabled",
      });
    }
    await tabRenameInput.fill("Rate limiter v2");
    await tabRenameInput.press("Enter");

    await expect(agentsTree.getByRole("treeitem", { name: "Rate limiter v2" })).toBeVisible();
    await expect(page.getByTestId("comparison-header")).toContainText("Rate limiter v2");
    await expect(page.getByRole("tab", { name: "Compare: Rate limiter v2" })).toBeVisible();
  });
}
