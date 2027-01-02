import type { Page } from "@playwright/test";
import type { AgentEntry, AgentTask } from "../src/bindings";
import { expect, finger, hitSize, ipcCalls, stubDesktop, test, waitForPhoneSheetLayout } from "./fixtures";

test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { width: 402, height: 874 },
  screen: { width: 402, height: 874 },
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
});

const root = "/dev/acme-api";
function task(id: string, title: string, branch: string | null, extra: Partial<AgentTask> = {}): AgentTask {
  return {
    id,
    title,
    branch,
    provider: "codex",
    status: "needsInput",
    isolation: branch ? "worktree" : "local",
    cwd: branch ? `/worktrees/${id}` : root,
    config: [],
    commands: [],
    queue: [],
    usage: null,
    error: null,
    model: null,
    base: null,
    baseCommit: null,
    createdMs: 0,
    updatedMs: 0,
    ...extra,
  };
}

const approval: Extract<AgentEntry, { type: "permission" }> = {
  type: "permission",
  id: 7,
  title: "Run checkout tests",
  command: "pnpm test checkout",
  options: [
    { id: "once", name: "Allow once", kind: "allow_once" },
    { id: "no", name: "Decline", kind: "reject_once" },
  ],
  chosen: null,
};
const member = task("worker", "Run release tests", "release/tests", {
  status: "running",
  swarm: { swarmId: "s", member: "tester" },
  remote: { machine: "lab", label: "Lab VM", cwd: "/work/release" },
});
const question: AgentEntry = {
  type: "question",
  id: "label",
  title: "Zero total",
  questions: [
    {
      header: "",
      question: "How should a zero total appear on the receipt?",
      multiSelect: false,
      options: ["No charge", "Free"].map((label) => ({ label, description: "", preview: null })),
    },
  ],
  chosen: null,
};

async function openAgents(page: Page, theme: "light" | "dark" = "light", initialRequest = false) {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Tool Windows" }).getByRole("button", { name: "Agents" }).tap();
  await stubDesktop(page);
  const tasks = [
    task("retry", "Fix retry handling", "fix/retries"),
    task("receipt", "Receipt wording", "agent/receipts", { provider: "claude" }),
    task("totals", "Audit cart totals", "agent/totals", {
      status: "running",
      queue: [{ id: "queued", prompt: { text: "Check tax next.", files: [], images: [] } }],
    }),
    task("release", "Release checks", null, { status: "running", swarm: { swarmId: "s", member: "coordinator" } }),
    member,
    task("guide", "Refresh API guide", null, {
      provider: "copilot",
      status: "ready",
      promptSuggestions: [
        "按这个版本改 README.md",
        "Update the examples in every section of the guide, then check the links",
      ],
    }),
    task("past", "Older task", null, { status: "archived" }),
  ];
  const entries: Record<string, AgentEntry[]> = {
    retry: [
      { type: "user", text: "Retry a failed checkout up to three times. Keep the change small.", attachments: [] },
      { type: "agent", text: "I raised the retry limit from 1 to 3. Only transient errors are retried." },
      approval,
    ],
    receipt: [
      { type: "user", text: "Make receipts clearer when store credit covers the whole order.", attachments: [] },
      { type: "agent", text: "The receipt still shows the full price, which looks like a balance due." },
      question,
    ],
    totals: [
      { type: "user", text: "Why do totals differ by a cent on split orders?", attachments: [] },
      { type: "agent", text: "The cart rounds each item. The receipt rounds the order once." },
    ],
    worker: [{ ...approval, command: "pnpm test release" }],
  };
  if (initialRequest) entries.retry!.push({ ...approval, id: 8, command: "pnpm test integration" });
  await page.evaluate(
    async ({ theme, tasks, entries, root, initialRequest }) => {
      const workspace = "/src/platform/phoneWorkspace.ts";
      const themeModule = "/src/workbench/theme.ts";
      const storeModule = "/src/features/agents/store.ts";
      const { useActiveWorkspace } = await import(workspace);
      const { connect, updateComposer } = await import(storeModule);
      (await import(themeModule)).previewTheme(theme);
      useActiveWorkspace.setState({
        current: {
          key: "orbit:acme",
          name: "acme-api",
          path: root,
          displayPath: root,
          hostId: "orbit",
          hostName: "Orbit VM",
          branch: "main",
          transport: "iroh",
          open: true,
          pinned: false,
          synced: 0,
          openedAtMs: 0,
        },
        ...(initialRequest
          ? {
              previous: { key: "studio:acme", hostName: "Studio Mac" },
              target: { task: "retry", request: { type: "permission", id: 8 } },
            }
          : {}),
      });
      const { handlers } = window.__ipc;
      let channel: unknown;
      handlers.agent_subscribe = ({ onEvent }) => {
        channel = onEvent;
        return tasks;
      };
      handlers.agent_providers = () =>
        ["Codex", "Claude Code", "Copilot"].map((name) => ({
          id: name.split(" ")[0]!.toLowerCase(),
          name,
          source: { kind: "builtin" },
          installed: true,
          commands: [],
          config: [],
          env: {},
          program: "test",
          command: "test",
          args: [],
        }));
      handlers.agent_swarm_list = () => [
        {
          id: "s",
          coordinator: "release",
          title: "Release checks",
          state: "running",
          members: [
            { task: "release", name: "coordinator", provider: "codex" },
            { task: "worker", name: "tester", provider: "codex", machine: "lab", machineLabel: "Lab VM" },
          ],
        },
      ];
      handlers.agent_entries = ({ task }) => structuredClone(entries[String(task)] ?? []);
      handlers.agent_grouped_changes = ({ task }) => ({
        commits: [],
        uncommitted:
          task === "retry"
            ? [
                {
                  path: "/worktrees/retry/src/checkout.ts",
                  relPath: "src/checkout.ts",
                  added: 1,
                  removed: 1,
                  kind: "modified",
                },
              ]
            : [],
      });
      handlers.agent_changes = () => [];
      handlers.vcs_diff_text = () => "@@ -3 +3 @@\n-const maxRetries = 1;\n+const maxRetries = 3;";
      handlers.vcs_branch_info = () => ({ head: "main" });
      handlers.vcs_branches = () => [];
      handlers.vcs_worktrees = () => [];
      handlers.agent_organize = ({ revision, organization }) => [
        true,
        Number(revision) + 1,
        organization ?? { groups: [], groupOf: {}, pinned: [], order: {} },
      ];
      handlers.agent_cancel = () => null;
      handlers.agent_delete = ({ task }) => {
        window.__ipc.send(channel, { type: "removed", id: String(task) });
        return null;
      };
      handlers.agent_create = () => ({
        ...tasks[0],
        id: "refunds",
        title: "Refund tests",
        status: "ready",
        branch: "agent/refunds",
      });
      handlers.agent_respond = handlers.agent_answer_question = ({ task, permission, question, option }) => {
        for (const [index, entry] of (entries[String(task)] ?? []).entries()) {
          if (entry.type === "permission" && entry.id === permission)
            entry.chosen = option === "no" ? "Decline" : "Allow once";
          else if (entry.type === "question" && entry.id === question) entry.chosen = "No charge";
          else continue;
          window.__ipc.send(channel, { type: "entry", task, subagent: null, index, entry });
        }
        const changed = tasks.find((t) => t.id === task);
        if (changed) window.__ipc.send(channel, { type: "task", task: { ...changed, status: "running" } });
        return null;
      };
      await connect();
      updateComposer("totals", { files: [{ path: "/worktrees/totals/cart.ts", rel: "cart.ts", attached: true }] });
    },
    { theme, tasks, entries, root, initialRequest },
  );
}

for (const theme of ["light", "dark"] as const) {
  test(`phone task switcher, scoped decisions and return in ${theme}`, async ({ page }, testInfo) => {
    await openAgents(page, theme);
    const totals = page.getByRole("button", { name: /Audit cart totals/ });
    await expect(totals).toBeVisible();
    await expect(page.getByText("2 need input", { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("01-list.png"), animations: "disabled" });
    await totals.tap();
    const detail = page.locator("[data-phone-detail]");
    const input = detail.locator("[data-agent-composer] .cm-content");
    await input.tap();
    await page.keyboard.insertText("Check gift cards before rounding.");
    await expect(input).toContainText("Check gift cards");
    await expect(detail.getByText("Check tax next.")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("02-draft.png"), animations: "disabled" });
    await totals.tap();
    const picker = page.getByRole("dialog", { name: "Switch Task" });
    const current = picker.getByRole("button", { name: /Audit cart totals/ });
    await expect(current).toHaveAttribute("aria-current", "true");
    await expect(current).toContainText("Draft");
    await expect(picker.getByRole("listitem").first()).toContainText("Fix retry handling");
    await page.screenshot({ path: testInfo.outputPath("03-picker.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(totals).toBeFocused();
    await detail.getByRole("button", { name: "Switch", exact: true }).tap();
    await picker.getByRole("button", { name: /Fix retry handling/ }).tap();
    const card = detail.getByRole("region", { name: "Codex wants to run a command" });
    const allow = card.getByRole("button", { name: "Allow Once", exact: true });
    await expect(allow).toBeInViewport({ ratio: 1 });
    expect((await hitSize(allow)).height).toBeGreaterThanOrEqual(44);
    await expect(card).toContainText("Orbit VM");
    await expect(card).toContainText("fix/retries");
    await expect(card).toContainText("/worktrees/retry");
    await expect(card).toContainText("pnpm test checkout");
    await expect(detail.getByText("+const maxRetries = 3;")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("04-approval.png"), animations: "disabled" });
    expect(await ipcCalls(page, "agent_respond")).toEqual([]);
    await allow.tap();
    const next = detail.getByRole("button", { name: "Next: Receipt wording" });
    await expect(next).toBeVisible();
    await expect(detail.getByText("Allowed once", { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("05-confirmed.png"), animations: "disabled" });
    expect(await ipcCalls(page, "agent_respond")).toEqual([{ task: "retry", permission: 7, option: "once" }]);
    await next.tap();
    const form = detail.getByRole("form", { name: "Zero total" });
    const submit = form.getByRole("button", { name: "Send Answer" });
    await expect(submit).toBeDisabled();
    await form.getByRole("radio", { name: /No charge/ }).check();
    expect(await ipcCalls(page, "agent_answer_question")).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath("06-question.png"), animations: "disabled" });
    await submit.tap();
    await expect(detail.getByText("Answer received on Orbit VM")).toBeVisible();
    expect(await ipcCalls(page, "agent_answer_question")).toEqual([
      {
        task: "receipt",
        question: "label",
        answer: JSON.stringify({ "How should a zero total appear on the receipt?": ["No charge"] }),
      },
    ]);
    await detail.getByRole("button", { name: "Return to Audit cart totals" }).tap();
    await expect(input).toContainText("Check gift cards before rounding.");
    await expect(detail.getByText("cart.ts")).toBeVisible();
    await expect(detail.getByText("Check tax next.")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("07-return.png"), animations: "disabled" });
    expect(await ipcCalls(page, "agent_prompt")).toEqual([]);
    expect(await ipcCalls(page, "agent_cancel")).toEqual([]);
    await page.getByRole("button", { name: "Back", exact: true }).tap();
    // Both answered tasks run again: nothing is left waiting for input.
    await expect(page.getByRole("button", { name: /Receipt wording.*Running/ })).toBeVisible();
    await expect(page.getByText(/need(s)? input$/)).toHaveCount(0);
  });
}

test("a target queued before subscription opens that request, not the first one in the task", async ({ page }) => {
  await openAgents(page, "dark", true);
  const card = page.getByRole("region", { name: "Codex wants to run a command" });
  await expect(card).toContainText("pnpm test integration");
  await expect(card).not.toContainText("pnpm test checkout");
  await card.getByRole("button", { name: "Allow Once" }).tap();
  await expect(page.getByRole("button", { name: "Return to Studio Mac" })).toBeVisible();
  expect(await ipcCalls(page, "agent_respond")).toEqual([{ task: "retry", permission: 8, option: "once" }]);
});

test("a short phone viewport keeps pending approval actions above the keyboard", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 688 });
  await openAgents(page);
  await page.getByRole("button", { name: /Fix retry handling/ }).tap();
  const detail = page.locator("[data-phone-detail]");
  const input = detail.locator("[data-agent-composer] .cm-content");
  await input.tap();
  await page.evaluate(() => document.documentElement.setAttribute("data-keyboard", ""));
  await page.setViewportSize({ width: 320, height: 420 });
  await expect(input).toBeInViewport();
  for (const name of ["Allow Once", "Decline"]) {
    await expect(detail.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 0.99 });
  }
  await page.screenshot({ path: testInfo.outputPath("approval-keyboard.png"), animations: "disabled" });
  expect(await ipcCalls(page, "agent_respond")).toEqual([]);
});

test("switching tasks preserves the reader’s place and never sends or stops a turn", async ({ page }) => {
  await openAgents(page);
  await page.evaluate(() => {
    const read = window.__ipc.handlers.agent_entries!;
    window.__ipc.handlers.agent_entries = (args) =>
      args.task === "totals"
        ? Array.from({ length: 30 }, (_, i) => [
            { type: "user", text: `Example ${i}`, attachments: [] },
            { type: "agent", text: `Response ${i}.` },
          ]).flat()
        : read(args);
  });
  const totals = page.getByRole("button", { name: /Audit cart totals/ });
  await totals.tap();
  const detail = page.locator("[data-phone-detail]");
  await expect(detail.getByText("Response 29.")).toBeInViewport();
  const row = detail.locator('[data-turn-row="0"]');
  // Reach the first turn through the phone's on-demand history before switching tasks.
  await expect(row).toHaveCount(0);
  await detail.locator('[data-turn-row="20"]').evaluate((node) => {
    const scroll = node.parentElement!;
    scroll.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    scroll.scrollTop = 0;
  });
  await expect(row).toHaveCount(1);
  const top = await row.evaluate((node) => {
    const scroll = node.parentElement!;
    scroll.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    scroll.scrollTop = 230;
    return scroll.scrollTop;
  });
  expect(top).toBeGreaterThan(0);
  await totals.tap();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Receipt wording/ })
    .tap();
  await detail.getByRole("button", { name: "Return to Audit cart totals" }).tap();
  await expect.poll(() => row.evaluate((el) => el.parentElement!.scrollTop)).toBe(top);
  expect(await ipcCalls(page, "agent_prompt")).toEqual([]);
  expect(await ipcCalls(page, "agent_cancel")).toEqual([]);
});

test("suggests a separate checkout without changing where a new task starts until explicitly chosen", async ({
  page,
}, testInfo) => {
  await openAgents(page);
  await page.getByRole("button", { name: "New Task", exact: true }).tap();
  const detail = page.locator("[data-phone-detail]");
  await expect(detail).toContainText("Release checks is using main");
  await expect(detail.getByRole("button", { name: "Isolation" })).toContainText("Local");
  await detail.getByRole("button", { name: "Isolation" }).tap();
  await page.getByRole("option", { name: /New worktree/ }).tap();
  await detail.locator("[data-agent-composer] .cm-content").tap();
  await page.keyboard.insertText("Add tests for refunds on orders paid with gift cards.");
  await page.screenshot({ path: testInfo.outputPath("new-task.png"), animations: "disabled" });
  await detail.getByRole("button", { name: "Create Task" }).tap();
  await expect.poll(() => ipcCalls(page, "agent_create")).toMatchObject([{ request: { isolation: "worktree" } }]);
});

for (const when of ["during review", "while offline"]) {
  test(`an approval answered elsewhere ${when} is read-only`, async ({ page, context }) => {
    await openAgents(page);
    await page.getByRole("button", { name: /Fix retry handling/ }).tap();
    const allow = page.getByRole("button", { name: "Allow Once", exact: true });
    await expect(allow).toBeVisible();
    if (when === "while offline") {
      await context.setOffline(true);
      await expect(allow).toHaveCount(0);
      await expect(page.getByText("Unable to verify this request. Reconnect to review it.")).toBeVisible();
    }
    await page.evaluate(() => {
      const read = window.__ipc.handlers.agent_entries!;
      window.__ipc.handlers.agent_entries = (args) =>
        (read(args) as AgentEntry[]).map((e) => (e.type === "permission" ? { ...e, chosen: "Allow once" } : e));
    });
    if (when === "while offline") await context.setOffline(false);
    else await allow.tap();
    await expect(page.getByText("Already answered")).toBeVisible();
    await expect(allow).toHaveCount(0);
    expect(await ipcCalls(page, "agent_respond")).toEqual([]);
  });
}

test("a lost acknowledgement never resends, including after leaving and re-opening the task", async ({ page }) => {
  await openAgents(page);
  await page.evaluate(() => {
    window.__ipc.handlers.agent_respond = () => {
      throw { kind: "unavailable", message: "Disconnected" };
    };
  });
  const task = page.getByRole("button", { name: /Fix retry handling/ });
  await task.tap();
  await page.getByRole("button", { name: "Allow Once", exact: true }).tap();
  const check = page.getByRole("button", { name: "Check Status" });
  await expect(check).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).tap();
  await task.tap();
  await expect(check).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow Once", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Next:/ })).toHaveCount(0);
  await page.evaluate(() => {
    const read = window.__ipc.handlers.agent_entries!;
    window.__ipc.handlers.agent_entries = (args) =>
      (read(args) as AgentEntry[]).map((e) => (e.type === "permission" ? { ...e, chosen: "Allow once" } : e));
  });
  await check.tap();
  await expect(page.getByRole("button", { name: "Next: Receipt wording" })).toBeVisible();
  expect(await ipcCalls(page, "agent_respond")).toHaveLength(1);
});

test("filter by provider, branch or attention; stop only the selected task and inspect the member’s machine", async ({
  page,
}, testInfo) => {
  await openAgents(page);
  await page.setViewportSize({ width: 320, height: 667 });
  const search = page.getByRole("textbox", { name: "Search tasks" });
  await search.fill("Claude Code");
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await expect(page.getByRole("listitem")).toContainText("Receipt wording");
  await search.fill("agent/totals");
  await expect(page.getByRole("listitem")).toContainText("Audit cart totals");
  await search.fill("");
  await page.getByRole("button", { name: /Archived 1/ }).tap();
  await expect(page.getByRole("button", { name: /Older task/ })).toBeVisible();
  await page.getByRole("button", { name: "Show only tasks that need input" }).tap();
  await expect(page.getByRole("listitem")).toHaveCount(2);
  await page.getByRole("button", { name: "Show only tasks that need input" }).tap();
  const row = page.getByRole("listitem").filter({ hasText: "Audit cart totals" });
  await row.getByRole("button", { name: /Audit cart totals/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Pin", exact: true }).tap();
  await expect(page.getByRole("button", { name: /Pinned 1/ })).toBeVisible();
  await expect(page.getByRole("listitem").first()).toContainText("Fix retry handling");
  await row.getByRole("button", { name: /Audit cart totals/ }).click({ button: "right" });
  const stop = page.getByRole("menuitem", { name: "Stop This Turn" });
  await expect(stop).toBeVisible();
  await waitForPhoneSheetLayout(page);
  expect((await hitSize(stop)).height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: testInfo.outputPath("task-actions.png"), animations: "disabled" });
  await stop.tap();
  await expect.poll(() => ipcCalls(page, "agent_cancel")).toEqual([{ task: "totals", subagent: null }]);
  const worker = page.getByRole("button", { name: /Run release tests/ });
  await expect(worker).toHaveCount(0);
  await page.getByRole("button", { name: "Swarm members" }).tap();
  await expect(worker).toContainText("Lab VM");
  await page.evaluate(async (worker) => {
    const channel = window.__ipc.calls.find((c) => c.cmd === "agent_subscribe")!.args.onEvent;
    window.__ipc.send(channel, { type: "task", task: { ...worker, status: "needsInput" } });
    const workspace = "/src/platform/phoneWorkspace.ts";
    (await import(workspace)).useActiveWorkspace.setState({
      target: { task: "worker", request: { type: "permission", id: 7 } },
    });
  }, member);
  const card = page.getByRole("region", { name: "Codex wants to run a command" });
  await expect(card).toContainText("Lab VM");
  await expect(card).toContainText("/work/release");
  await expect(card).toContainText("release/tests");
  await expect(card).not.toContainText("/worktrees/worker");
  await expect(page.getByRole("button", { name: "Message Coordinator" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("member.png"), animations: "disabled" });
  await card.getByRole("button", { name: "Decline" }).tap();
  await expect.poll(() => ipcCalls(page, "agent_respond")).toEqual([{ task: "worker", permission: 7, option: "no" }]);
});

test("a narrow phone keeps translated requests readable and the task picker keyboard accessible", async ({
  page,
}, testInfo) => {
  await openAgents(page, "dark");
  await page.setViewportSize({ width: 320, height: 667 });
  await page.evaluate(async () => {
    const locale = "/src/platform/i18n.ts";
    await (await import(locale)).setLocale("zh");
    document.documentElement.style.setProperty("--phone-hit", "48px");
  });
  const search = page.getByRole("textbox", { name: "搜索任务" });
  await search.focus();
  await page.keyboard.press("ArrowDown");
  const open = page.getByRole("button", { name: /Fix retry handling/ });
  await expect(open).toBeFocused();
  await page.keyboard.press("Enter");
  const detail = page.locator("[data-phone-detail]");
  const allow = detail.getByRole("button", { name: "允许一次", exact: true });
  await expect(allow).toBeInViewport({ ratio: 1 });
  expect((await hitSize(allow)).height).toBeGreaterThanOrEqual(48);
  expect(await detail.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath("translated-approval.png"), animations: "disabled" });
  await open.tap();
  const picker = page.getByRole("dialog", { name: "切换任务" });
  await expect(picker.getByRole("textbox", { name: "搜索任务" })).toBeVisible();
  await expect(picker.getByRole("button", { name: /Receipt wording/ })).toContainText("等待输入");
  await picker.getByRole("button", { name: /Receipt wording/ }).tap();
  await expect(detail.getByRole("button", { name: "发送答复" })).toBeInViewport({ ratio: 1 });
  expect(await detail.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath("translated-question.png"), animations: "disabled" });
});

test("phone review keeps counts and file navigation visible at narrow widths", async ({ page }) => {
  await openAgents(page);
  await page.evaluate(() => {
    window.__ipc.handlers.agent_changes = () =>
      ["api.ts", "guide.md"].map((name) => ({
        path: `/dev/acme-api/${name}`,
        relPath: name,
        kind: "modified",
        added: 18,
        removed: 3,
        oldPath: null,
        repo: null,
      }));
  });
  await page.getByRole("button", { name: /Refresh API guide/ }).tap();
  await page.getByRole("button", { name: "Review", exact: true }).tap();
  const bar = page.getByRole("toolbar", { name: "Combined Changes Diff" });
  for (const width of [402, 320]) {
    await page.setViewportSize({ width, height: 667 });
    await expect(bar.getByText("+36")).toBeInViewport({ ratio: 1 });
    await expect(bar.getByText("−6")).toBeInViewport({ ratio: 1 });
    for (const name of ["Previous File", "Next File", "More Actions"]) {
      const button = bar.getByRole("button", { name, exact: true });
      await expect(button).toBeInViewport({ ratio: 1 });
      expect((await button.boundingBox())!.width).toBeGreaterThanOrEqual(36);
    }
  }
  await bar.getByRole("button", { name: "More Actions" }).tap();
  await expect(page.getByRole("menuitem", { name: "Rollback All Changes…" })).toBeVisible();
});

test("non-archived tasks can be deleted from the mobile action sheet and from an open session", async ({ page }) => {
  await openAgents(page);
  const guideRow = page.getByRole("listitem").filter({ hasText: "Refresh API guide" });
  await guideRow.getByRole("button", { name: /Refresh API guide/ }).click({ button: "right" });
  const deleteItem = page.getByRole("menuitem", { name: "Delete…", exact: true });
  await expect(deleteItem).toBeVisible();
  await waitForPhoneSheetLayout(page);
  expect((await hitSize(deleteItem)).height).toBeGreaterThanOrEqual(44);
  await deleteItem.tap();
  const dialog = page.getByRole("dialog", { name: "Delete Agent Task" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Delete", exact: true }).tap();
  await expect
    .poll(() => ipcCalls(page, "agent_delete"))
    .toEqual([{ task: "guide", removeWorktree: false, deleteSession: false }]);
  await expect(page.getByRole("button", { name: /Refresh API guide/ })).toHaveCount(0);

  // Also verify deleting the currently open session from its header menu returns to the task list.
  await page.getByRole("button", { name: /Audit cart totals/ }).tap();
  const detail = page.locator("[data-phone-detail]");
  await expect(detail).toBeVisible();
  await page.getByRole("button", { name: "Task Actions" }).tap();
  await page.getByRole("menuitem", { name: "Delete…", exact: true }).tap();
  await page
    .getByRole("dialog", { name: "Delete Agent Task" })
    .getByRole("button", { name: "Delete", exact: true })
    .tap();
  await expect
    .poll(() => ipcCalls(page, "agent_delete"))
    .toEqual([
      { task: "guide", removeWorktree: false, deleteSession: false },
      { task: "totals", removeWorktree: true, deleteSession: false },
    ]);
  await expect(detail).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Audit cart totals/ })).toHaveCount(0);
});

test("Attach File in the mobile composer opens the device file picker and stages the chosen file", async ({ page }) => {
  await openAgents(page);
  await page.evaluate(async () => {
    const choosePath = "/src/platform/choosePath.ts";
    (await import(/* @vite-ignore */ choosePath)).setCommandsRunElsewhere(true);
    window.__ipc.handlers.agent_stage_attachment = ({ name }) => ({
      path: `/host/store/_drafts.attachments/phone-${String(name)}`,
      name: String(name),
      size: 16,
      mimeType: "application/pdf",
    });
  });

  await page.getByRole("button", { name: /Fix retry handling/ }).tap();
  const detail = page.locator("[data-phone-detail]");
  await expect(detail).toBeVisible();

  await detail.getByRole("button", { name: "Add Context" }).tap();
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Attach File…" }).tap();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: "phone-spec.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n%%EOF\n"),
  });

  await expect(detail.getByText("phone-spec.pdf")).toBeVisible();
  await expect
    .poll(() => ipcCalls(page, "agent_stage_attachment"))
    .toEqual([expect.objectContaining({ task: "retry", name: "phone-spec.pdf" })]);
});

test("mobile prose inputs enable autocorrect and predictive text while search fields stay off", async ({ page }) => {
  await openAgents(page);

  // Task search stays technical: autocorrect, autocapitalize, and spellcheck remain disabled.
  const search = page.getByRole("textbox", { name: "Search tasks" });
  await expect(search).toHaveAttribute("autocorrect", "off");
  await expect(search).toHaveAttribute("autocapitalize", "off");
  await expect(search).toHaveAttribute("spellcheck", "false");

  // Open a task with an active question so we can verify both the chat composer and the Other answer box.
  await page.getByRole("button", { name: /Receipt wording/ }).tap();
  const detail = page.locator("[data-phone-detail]");
  const composer = detail.locator("[data-agent-composer] .cm-content");
  await expect(composer).toHaveAttribute("spellcheck", "true");
  await expect(composer).toHaveAttribute("autocorrect", "on");
  await expect(composer).toHaveAttribute("autocapitalize", "sentences");
  await expect(composer).toHaveAttribute("writingsuggestions", "true");
  await expect(composer).toHaveAttribute("enterkeyhint", "send");

  await detail.getByRole("radio", { name: "Other" }).tap();
  const answer = detail.getByPlaceholder("Type your answer");
  await expect(answer).toHaveAttribute("spellcheck", "true");
  await expect(answer).toHaveAttribute("autocorrect", "on");
  await expect(answer).toHaveAttribute("autocapitalize", "sentences");
  await expect(answer).toHaveAttribute("writingsuggestions", "true");
  await expect(answer).toHaveAttribute("enterkeyhint", "send");
});

for (const theme of ["light", "dark"] as const) {
  test(`a prompt suggestion is used by a tap or by Space in ${theme}`, async ({ page }, testInfo) => {
    await openAgents(page, theme);
    await page.getByRole("button", { name: /Refresh API guide/ }).tap();
    const composer = page.locator("[data-phone-detail] [data-agent-composer]");
    const input = composer.locator(".cm-content");
    const use = composer.getByRole("button", { name: "Use suggestion" });
    const next = composer.getByRole("button", { name: "Next suggestion" });
    await expect(use).toBeVisible();
    for (const button of [use, next]) {
      // Polled: the page is still sliding in.
      await expect
        .poll(async () => {
          const { width, height } = await hitSize(button);
          return Math.min(width, height);
        })
        .toBeGreaterThanOrEqual(44);
    }
    await composer.screenshot({ path: testInfo.outputPath("suggestion.png"), animations: "disabled" });

    // Tapping the buttons leaves the box unfocused, so no keyboard comes up.
    await next.tap();
    await expect(next).toHaveText("2/2");
    await composer.screenshot({ path: testInfo.outputPath("suggestion-long.png"), animations: "disabled" });
    await use.tap();
    await expect(input).toHaveText(/^Update the examples in every section/);
    await expect(input).not.toBeFocused();
    await expect(use).toBeHidden();
    await composer.screenshot({ path: testInfo.outputPath("suggestion-used.png"), animations: "disabled" });

    // The text itself focuses the box; Space there uses the suggestion, and is a space afterwards.
    await input.tap();
    await input.press("Meta+a");
    await input.press("Backspace");
    await expect(use).toBeVisible();
    await next.tap();
    await expect(input).toBeFocused();
    await expect(next).toHaveText("1/2");
    await composer.screenshot({ path: testInfo.outputPath("suggestion-focused.png"), animations: "disabled" });
    await page.keyboard.press("Space");
    await expect(input).toHaveText("按这个版本改 README.md");
    await page.keyboard.press("Space");
    await page.keyboard.insertText("now");
    await expect(input).toHaveText("按这个版本改 README.md now");
    expect(await ipcCalls(page, "agent_prompt")).toEqual([]);
  });
}

test("phone conversation keeps native text selection, quotes just the selection and exposes code copy", async ({
  page,
  browserName,
}) => {
  await openAgents(page);
  const code = "const amount = calculateTotalBeforeStoreCredit(cart, currency);";
  await page.evaluate((code) => {
    window.__ipc.handlers.agent_entries = () => [
      { type: "user", text: "Check the cart.", attachments: [] },
      {
        type: "agent",
        text: "The cart rounds each item.\n\n[Details](https://example.com)\n\n```js\n" + code + "\n```",
      },
    ];
    window.__ipc.handlers.clipboard_write_text = () => null;
  }, code);
  await page.getByRole("button", { name: /Audit cart totals/ }).tap();
  const detail = page.locator("[data-phone-detail]");
  const reply = detail.getByText("The cart rounds each item.", { exact: true });
  const copy = detail.getByRole("button", { name: "Copy Code", exact: true });
  await expect(copy).toHaveCSS("opacity", "1");
  expect(Math.round((await copy.boundingBox())!.width)).toBeGreaterThanOrEqual(44);
  await copy.tap();
  await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toEqual([{ text: code }]);

  if (browserName === "chromium") {
    const touch = await finger(page);
    const box = (await reply.boundingBox())!;
    await touch.down(box.x + 35, box.y + 10);
    await page.waitForTimeout(700);
    await touch.up();
    await expect(page.getByRole("menu")).toHaveCount(0);
    const link = (await detail.getByRole("link", { name: "Details" }).boundingBox())!;
    await touch.down(link.x + 10, link.y + 8);
    await expect(page.getByRole("menuitem", { name: "Copy Link Address" })).toBeVisible();
    await touch.up();
    await page.keyboard.press("Escape");
  }

  // Touch emulation doesn't provide the OS selection handles.
  await reply.evaluate((el) => window.getSelection()!.setBaseAndExtent(el.firstChild!, 4, el.firstChild!, 15));
  await detail.getByRole("button", { name: "Quote", exact: true }).tap();
  const composer = detail.locator("[data-agent-composer] .cm-content");
  await expect(composer).toContainText("cart rounds");
  await expect(composer).not.toContainText("each item");
  await expect(composer).toBeFocused();
});

test("find in conversation from the phone task menu searches the displayed session", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await openAgents(page, "dark");
  await page.getByRole("button", { name: /Audit cart totals/ }).tap();
  await page.getByRole("button", { name: "Task Actions" }).tap();
  await page.getByRole("menuitem", { name: "Find in Conversation" }).tap();
  const bar = page.locator("[data-phone-detail]").getByRole("search");
  const field = bar.getByLabel("Find in Conversation");
  await expect(field).toBeFocused();
  await field.fill("rounds");
  await expect(bar).toContainText("1/2");
  await bar.getByRole("button", { name: "Next Occurrence" }).tap();
  await expect(bar).toContainText("2/2");
  await bar.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(bar).toBeHidden();
});
