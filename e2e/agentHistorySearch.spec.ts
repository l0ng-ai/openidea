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
  test(`finds messages of past conversations and opens them in ${theme}`, async ({ workbench: page }) => {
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
        {
          type: "subagent",
          id: "sub-audit",
          title: "Pool auditor",
          description: "Check retry policy",
          status: "done",
          error: null,
          prompt: "Audit pool timeout config",
          reply: "Verified backoff limits",
          tools: 1,
          activity: null,
          startedMs: now - 86_400_000,
          endedMs: now - 86_390_000,
          cancellable: false,
        },
      ],
      "task-pool:sub-audit": [
        { type: "message", incoming: true, text: "Audit pool timeout config" },
        { type: "agent", text: "Subagent verified retry_backoff_ms upper bound." },
      ],
    };

    await page.evaluate(
      async ({ seedTasks, seedEntries, activeTheme }) => {
        const themePath = "/src/workbench/theme.ts";
        await (await import(/* @vite-ignore */ themePath)).setTheme(activeTheme);

        const h = window.__ipc.handlers;
        h.agent_entries = ({ task, subagent }) =>
          seedEntries[subagent ? `${String(task)}:${String(subagent)}` : String(task)] ?? [];
        h.agent_changes = () => [];
        h.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
        h.agent_recorded_changes = () => [];
        h.agent_commands = () => [];
        h.agent_mark_read = () => null;
        h.cancel_request = () => null;
        h.agent_search_history = (): AgentHistorySearchResult => ({
          indexing: false,
          results: [
            {
              taskId: "task-pool",
              matchCount: 3,
              topHits: [
                {
                  subagentId: null,
                  entryIndex: 1,
                  kind: "agent",
                  snippet: "Increased retry_backoff_ms to 500ms for transient pool resets.",
                  highlights: [{ start: 16, end: 23 }],
                },
                {
                  subagentId: "sub-audit",
                  entryIndex: 1,
                  kind: "agent",
                  snippet: "Subagent verified retry_backoff_ms upper bound.",
                  highlights: [{ start: 24, end: 31 }],
                },
              ],
            },
          ],
        });
        h.agent_search_task = ({ query }) => {
          const text = String(query).toLowerCase();
          if (text.includes("subagent upper")) {
            return {
              indexing: false,
              matchCount: 1,
              hits: [
                {
                  subagentId: "sub-audit",
                  entryIndex: 1,
                  kind: "agent",
                  snippet: "Subagent verified retry_backoff_ms upper bound.",
                  highlights: [
                    { start: 0, end: 8 },
                    { start: 35, end: 40 },
                  ],
                },
              ],
            };
          }
          return {
            indexing: false,
            matchCount: 2,
            hits: [
              {
                subagentId: null,
                entryIndex: 1,
                kind: "agent",
                snippet: "Increased retry_backoff_ms to 500ms for transient pool resets.",
                highlights: [{ start: 16, end: 23 }],
              },
              {
                subagentId: "sub-audit",
                entryIndex: 1,
                kind: "agent",
                snippet: "Subagent verified retry_backoff_ms upper bound.",
                highlights: [{ start: 24, end: 31 }],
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

    // The query matches a title and messages of another task.
    await search.fill("backoff");

    const tree = agents.getByRole("tree", { name: "Agent tasks" });
    await expect(tree.getByText("In Conversations", { exact: true })).toBeVisible();
    await expect(tree.locator('[data-tree-key="task-deploy"]')).toBeVisible();
    await expect(tree.locator('[data-tree-key="ht:task-pool"]')).toContainText("Connection pool cleanup");
    await expect(tree.locator('[data-tree-key="ht:task-pool"]')).toContainText("Archived");
    await expect(tree.locator('[data-tree-key="ht:task-pool"]')).toContainText("+1 more");

    const agentHit = tree.locator('[data-tree-key="hh:task-pool::1"]');
    await expect(agentHit).toBeVisible();
    await expect(agentHit.locator("mark")).toHaveText("backoff");

    // Clicking the main-conversation hit opens the task and shows the matched entry.
    await agentHit.click();
    const editor = page.getByRole("region", { name: "Editor" });
    await expect(editor.getByText("Increased retry_backoff_ms to 500ms for transient pool resets.")).toBeVisible();

    // Clicking the subagent hit switches into the subagent view and shows its matched entry.
    const subagentHit = tree.locator('[data-tree-key="hh:task-pool:sub-audit:1"]');
    await subagentHit.click();
    await expect(editor.getByText("Subagent verified retry_backoff_ms upper bound.")).toBeVisible();

    // Opening Find in Conversation inside the jumped session pre-seeds the plain query.
    await editor.getByText("Subagent verified retry_backoff_ms upper bound.").click();
    await page.keyboard.press("Meta+f");
    const findInput = editor.getByRole("textbox", { name: "Find in Conversation" });
    await expect(findInput).toHaveValue("backoff");

    // Toggle the ranked FTS5 panel for this session + subagents and jump back to the main message.
    const rankedToggle = editor.getByTestId("find-ranked-toggle");
    await expect(rankedToggle).toHaveText("2");
    await expect(editor.getByTestId("find-ranked-panel")).toBeHidden();
    await rankedToggle.click();

    const rankedPanel = editor.getByTestId("find-ranked-panel");
    await expect(rankedPanel).toBeVisible();
    await expect(rankedPanel.getByText("Pool auditor")).toBeVisible();
    await rankedPanel.getByRole("option").first().click();
    await expect(editor.getByText("Increased retry_backoff_ms to 500ms for transient pool resets.")).toBeVisible();

    // Scattered keywords with 0 exact matches keep "0 results" and stay collapsed until ArrowDown / button click.
    await findInput.fill("subagent upper");
    await expect(editor.getByText("0 results")).toBeVisible();
    await expect(rankedToggle).toHaveText("1");
    await expect(rankedPanel).toBeHidden();

    // Opening with ArrowDown shows "No exact matches"; Enter jumps into the subagent and highlights matched words.
    await findInput.press("ArrowDown");
    await expect(rankedPanel).toBeVisible();
    await expect(rankedPanel).toContainText("No exact matches");
    await findInput.press("Enter");
    await expect(editor.getByText("Subagent verified retry_backoff_ms upper bound.")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          Array.from(CSS.highlights.get("agent-search-hit") ?? []).map((range) => {
            const live = document.createRange();
            live.setStart(range.startContainer, range.startOffset);
            live.setEnd(range.endContainer, range.endOffset);
            return live.toString();
          }),
        ),
      )
      .toEqual(["Subagent", "upper"]);

    // Closing FindBar clears the post-jump term highlights.
    await editor.getByRole("textbox", { name: "Find in Conversation" }).press("Escape");
    await expect.poll(() => page.evaluate(() => CSS.highlights.get("agent-search-hit")?.size ?? 0)).toBe(0);
  });
}
