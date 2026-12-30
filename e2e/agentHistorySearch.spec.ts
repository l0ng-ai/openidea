import type { AgentEntry, AgentHistorySearchResult, AgentTask } from "../src/bindings";
import { expect, stubDesktop, test } from "./fixtures";

function makeTask(id: string, title: string, status: AgentTask["status"], updatedMs: number): AgentTask {
  return {
    id,
    title,
    provider: "claude",
    status,
    isolation: "local",
    model: null,
    cwd: "/dev/acme-api",
    branch: "feat/retry-policy",
    base: null,
    baseCommit: null,
    error: null,
    createdMs: updatedMs - 600_000,
    updatedMs,
    config: [],
    commands: [],
    usage: null,
    queue: [],
  };
}

for (const theme of ["light", "dark"] as const) {
  test(`searches across conversation history with typo tolerance, tool toggle, and deep-link jump in ${theme}`, async ({
    workbench: page,
  }) => {
    await stubDesktop(page);
    const now = Date.now();
    const tasks: AgentTask[] = [
      makeTask("task-deploy", "Fix Kubernetes deployment backoff", "ready", now - 60_000),
      makeTask("task-pool", "Connection pool cleanup", "archived", now - 86_400_000),
    ];
    const entriesByTask: Record<string, AgentEntry[]> = {
      "task-pool": [
        { type: "user", text: "Audit connection timeouts on checkout-api", attachments: [] },
        { type: "agent", text: "Increased retry_backoff_ms to 500ms for transient pool resets." },
        {
          type: "tool",
          id: "tool-1",
          title: "Run tests",
          kind: "execute",
          status: "completed",
          locations: [],
          output: "stdout: retry_backoff_ms=500 verified",
          diffs: [],
          command: "cargo test pool",
        },
      ],
    };

    await page.evaluate(
      async ({ seedTasks, seedEntries, activeTheme }) => {
        const themePath = "/src/workbench/theme.ts";
        await (await import(/* @vite-ignore */ themePath)).setTheme(activeTheme);

        const h = window.__ipc.handlers;
        h.agent_entries = ({ task }) => seedEntries[String(task)] ?? [];
        h.agent_changes = () => [];
        h.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
        h.agent_recorded_changes = () => [];
        h.agent_commands = () => [];
        h.agent_mark_read = () => null;
        h.cancel_request = () => null;
        h.agent_search_history = ({ query, includeTools }): AgentHistorySearchResult => {
          const q = String(query);
          const withTools = Boolean(includeTools);
          return {
            indexing: false,
            plainQuery: q,
            results: [
              {
                taskId: "task-pool",
                archived: true,
                matchCount: withTools ? 4 : 3,
                topHits: [
                  {
                    subagentId: null,
                    entryIndex: 1,
                    kind: "agent",
                    snippet: "Increased retry_backoff_ms to 500ms for transient pool resets.",
                    highlights: [{ start: 10, end: 26 }],
                    timestampMs: Date.now() - 86_400_000,
                  },
                  ...(withTools
                    ? [
                        {
                          subagentId: null,
                          entryIndex: 2,
                          kind: "tool" as const,
                          snippet: "stdout: retry_backoff_ms=500 verified",
                          highlights: [{ start: 8, end: 24 }],
                          timestampMs: Date.now() - 86_400_000,
                        },
                      ]
                    : []),
                ],
              },
            ],
          };
        };

        const storePath = "/src/features/agents/store.ts";
        const contributionsPath = "/src/workbench/contributions.ts";
        const { useAgents } = await import(/* @vite-ignore */ storePath);
        useAgents.setState({
          loaded: true,
          error: null,
          providers: [],
          tasks: new Map(seedTasks.map((t) => [t.id, t])),
          docked: null,
          homeOpen: false,
        });
        (await import(/* @vite-ignore */ contributionsPath)).toolWindowService().show("agents", true);
      },
      { seedTasks: tasks, seedEntries: entriesByTask, activeTheme: theme },
    );

    const agents = page.locator('[data-toolwindow="agents"]');
    const search = agents.getByRole("textbox", { name: "Search tasks" });
    await expect(search).toBeVisible();

    // Typo query (`backof`) hits Tier 1 title ("Fix Kubernetes deployment backoff") AND Tier 2 conversation body.
    await search.fill("backof");

    const tree = agents.getByRole("tree", { name: "Agent tasks" });
    await expect(tree.getByText("In Conversations", { exact: true })).toBeVisible();
    await expect(tree.locator('[data-tree-key="task-deploy"]')).toBeVisible();
    await expect(tree.locator('[data-tree-key="ht:task-pool"]')).toContainText("Connection pool cleanup");
    await expect(tree.locator('[data-tree-key="ht:task-pool"]')).toContainText("Archived");
    await expect(tree.locator('[data-tree-key="ht:task-pool"]')).toContainText("+2 more");

    const agentHit = tree.locator('[data-tree-key="hh:task-pool::1"]');
    await expect(agentHit).toBeVisible();
    await expect(agentHit.locator("mark")).toHaveText("retry_backoff_ms");

    // Opt-in tool output toggle reveals tool-output snippet row.
    const toolToggle = agents.getByRole("button", { name: "Include tool output and thinking" });
    await toolToggle.click();
    await expect(tree.locator('[data-tree-key="hh:task-pool::2"]')).toBeVisible();
    await expect(tree.locator('[data-tree-key="hh:task-pool::2"]')).toContainText("Tool");

    // Clicking the conversation hit opens the task and highlights the target entry in the stream.
    await agentHit.click();
    const editor = page.getByRole("region", { name: "Editor" });
    await expect(editor.getByText("Increased retry_backoff_ms to 500ms for transient pool resets.")).toBeVisible();
  });
}
