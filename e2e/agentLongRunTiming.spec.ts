/** Long-run timing UX: mid-turn time-gap/day dividers, hover step clock times, live heartbeat, and start–end range. */
import type { AgentEntry, AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const local = (day: number, h: number, m: number, s = 0) => new Date(2026, 11, day, h, m, s).getTime();
const NOW = local(23, 9, 0, 0);

const BASE_TASK: AgentTask = {
  id: "long-done",
  title: "Staging migration",
  status: "ready",
  isolation: "local",
  provider: "copilot",
  model: null,
  cwd: "/dev/acme-api",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: local(22, 23, 24),
  updatedMs: local(23, 2, 40),
  config: [],
  commands: [],
  usage: null,
  queue: [],
  capabilities: { fork: true, rollback: true, steer: true, images: true },
};

const LONG_ENTRIES: AgentEntry[] = [
  {
    type: "user",
    text: "Run the full database migration, wait for CI, and verify staging.",
    attachments: [],
    sentMs: local(22, 23, 24, 0),
    doneMs: local(23, 2, 40, 0),
    steered: false,
  },
  {
    type: "tool",
    id: "t1",
    title: "Read migrations/042_users.sql",
    kind: "read",
    status: "completed",
    locations: ["/dev/acme-api/migrations/042_users.sql"],
    output: null,
    diffs: [],
    startedMs: local(22, 23, 24, 4),
    endedMs: local(22, 23, 24, 15),
  },
  {
    type: "tool",
    id: "t2",
    title: "Run sqlx migrate info",
    kind: "execute",
    status: "completed",
    locations: [],
    output: "2 pending migrations",
    diffs: [],
    startedMs: local(22, 23, 24, 16),
    endedMs: local(22, 23, 24, 25),
    command: "sqlx migrate info",
  },
  {
    type: "agent",
    text: "Found schema drift in two services. Updating the migration scripts.",
    sentMs: local(22, 23, 24, 26),
  },
  {
    type: "tool",
    id: "t3",
    title: "Run cargo test --workspace",
    kind: "execute",
    status: "completed",
    locations: [],
    output: "ok",
    diffs: [],
    startedMs: local(22, 23, 25, 0),
    endedMs: local(22, 23, 44, 0),
    command: "cargo test --workspace",
  },
  {
    type: "tool",
    id: "t4",
    title: "Read ci/staging.yml",
    kind: "read",
    status: "completed",
    locations: ["/dev/acme-api/ci/staging.yml"],
    output: null,
    diffs: [],
    startedMs: local(22, 23, 44, 2),
    endedMs: local(22, 23, 44, 10),
  },
  {
    type: "agent",
    text: "CI unit suite passed after 19m. Deploying to staging.",
    sentMs: local(22, 23, 44, 15),
  },
  {
    type: "tool",
    id: "t5",
    title: "Run ./scripts/soak-check.sh",
    kind: "execute",
    status: "completed",
    locations: [],
    output: "soak passed",
    diffs: [],
    startedMs: local(22, 23, 45, 0),
    endedMs: local(23, 0, 8, 0),
    command: "./scripts/soak-check.sh",
  },
  {
    type: "agent",
    text: "Midnight soak check completed with zero errors.",
    sentMs: local(23, 0, 8, 15),
  },
  {
    type: "agent",
    text: "Migration verified on staging with all checks green.",
    sentMs: local(23, 2, 40, 0),
  },
];

const SHORT_ENTRIES: AgentEntry[] = [
  {
    type: "user",
    text: "Check lint status.",
    attachments: [],
    sentMs: local(23, 8, 55, 0),
    doneMs: local(23, 8, 55, 45),
    steered: false,
  },
  {
    type: "agent",
    text: "Lint is clean.",
    sentMs: local(23, 8, 55, 45),
  },
];

const RUNNING_ENTRIES: AgentEntry[] = [
  {
    type: "user",
    text: "Run the overnight benchmark suite.",
    attachments: [],
    sentMs: local(23, 6, 46, 0),
    doneMs: null,
    steered: false,
  },
  {
    type: "agent",
    text: "Baseline captured cleanly.",
    sentMs: local(23, 7, 30, 15),
  },
  {
    type: "tool",
    id: "r1",
    title: "Run ./scripts/bench.sh --candidate",
    kind: "execute",
    status: "running",
    locations: [],
    output: "running shard 4/8...",
    diffs: [],
    startedMs: local(23, 8, 56, 0),
    endedMs: null,
    command: "./scripts/bench.sh --candidate",
  },
];

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: long turns render time-gap/day dividers, hover step times, start-end range, and live heartbeat`, async ({
    workbench: page,
  }) => {
    await page.clock.install({ time: NOW });
    await page.evaluate(
      async ({ task, entries, theme }) => {
        const themePath = "/src/workbench/theme.ts";
        const storePath = "/src/features/agents/store.ts";
        await (await import(/* @vite-ignore */ themePath)).setTheme(theme);
        const store = await import(/* @vite-ignore */ storePath);
        store.useAgents.setState({
          loaded: true,
          error: null,
          providers: [{ id: "copilot", name: "GitHub Copilot", base: "copilot", installed: true }],
          tasks: new Map([[task.id, task]]),
          entries: new Map([[task.id, entries]]),
          unread: new Set(),
          docked: null,
        });
        store.openTaskInEditorLocation(task.id);
      },
      { task: BASE_TASK, entries: LONG_ENTRIES, theme },
    );

    const stream = page.locator("[class*='_stream_']:visible").first();
    const dividers = stream.locator("[class*='_timeDivider_']");
    await expect(dividers).toHaveCount(3);
    const dec22 = new Date(local(22, 23, 44)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const dec23 = new Date(local(23, 0, 8)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    await expect(dividers.nth(0)).toContainText(dec22);
    await expect(dividers.nth(1)).toContainText(dec23);
    await expect(dividers.nth(2)).not.toContainText(dec23);

    // Final footer shows start–end range across midnight plus total duration.
    const footerTime = stream.locator("[class*='_messageFooter_'] [class*='_messageTime_']");
    await expect(footerTime).toContainText("–");
    await expect(footerTime).toContainText("3h 16m");

    // Hovering an intermediate agent message reveals its step clock time without affecting layout.
    const firstMsg = stream.locator("[class*='_agentMessage_']").first();
    const stepTime = firstMsg.locator("[class*='_stepTime_']");
    await expect(stepTime).toHaveCSS("opacity", "0");
    await firstMsg.hover();
    await expect(stepTime).toHaveCSS("opacity", "1");

    // Hovering a finished ProcessRun reveals its right-aligned clock time.
    const firstSummary = stream.locator("[class*='_processSummary_']").first();
    const processTime = firstSummary.locator("[class*='_processTime_']");
    await expect(processTime).toHaveCSS("opacity", "0");
    await firstSummary.hover();
    await expect(processTime).toHaveCSS("opacity", "1");

    // Running long turn shows total elapsed plus Updated Xm ago heartbeat when idle >= 1m.
    await page.evaluate(
      async ({ base, entries }) => {
        const storePath = "/src/features/agents/store.ts";
        const store = await import(/* @vite-ignore */ storePath);
        const running: AgentTask = { ...base, id: "long-running", title: "Benchmark", status: "running" };
        store.useAgents.setState({
          tasks: new Map([[running.id, running]]),
          entries: new Map([[running.id, entries]]),
        });
        store.openTaskInEditorLocation(running.id);
      },
      { base: BASE_TASK, entries: RUNNING_ENTRIES },
    );
    const working = page.locator("[class*='_working_']:visible").first();
    await expect(working).toContainText("2h 14m");
    await expect(working).toContainText("Updated 4m ago");

    // Short turns keep zero time dividers and omit the start–end range.
    await page.evaluate(
      async ({ base, entries }) => {
        const storePath = "/src/features/agents/store.ts";
        const store = await import(/* @vite-ignore */ storePath);
        const shortTask: AgentTask = { ...base, id: "short-done", title: "Quick lint", status: "ready" };
        store.useAgents.setState({
          tasks: new Map([[shortTask.id, shortTask]]),
          entries: new Map([[shortTask.id, entries]]),
        });
        store.openTaskInEditorLocation(shortTask.id);
      },
      { base: BASE_TASK, entries: SHORT_ENTRIES },
    );
    const shortStream = page.locator("[class*='_stream_']:visible").first();
    await expect(shortStream.locator("[class*='_timeDivider_']")).toHaveCount(0);
    await expect(shortStream.locator("[class*='_messageFooter_'] [class*='_messageTime_']")).not.toContainText("–");
  });
}
