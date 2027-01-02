/** `@` in a Claude Code composer names the subagents Claude Code reported, and the mention is sent as text. */
import type { Page } from "@playwright/test";
import type { AgentProvider, AgentSubagentType, AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const SUBAGENTS: AgentSubagentType[] = [
  { name: "test-runner", description: "Runs the tests that cover a change" },
  { name: "code-reviewer", description: "Reviews a finished change for bugs" },
  { name: "Release Notes Writer", description: "Writes the release notes" },
];

const provider: AgentProvider = {
  id: "claude",
  name: "Claude Code",
  command: "claude",
  program: "claude",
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
  source: { kind: "custom" },
  config: [],
  thoughtLevels: {},
};

const task: AgentTask = {
  id: "checkout-retries",
  title: "Add a retry limit to checkout",
  provider: "claude",
  status: "ready",
  isolation: "local",
  model: null,
  cwd: "/dev/acme-api",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [],
  usage: null,
  queue: [],
};

/**
 * Opens the session, or the New Agent Task page; what is sent is kept as `data-sent-prompt`. The
 * project's only file is `relPath`.
 */
async function openComposer(
  page: Page,
  provider: AgentProvider,
  task: AgentTask,
  { home = false, relPath = "src/review.ts" } = {},
) {
  await page.evaluate(
    async ({ provider, task, home, relPath }) => {
      const storePath = "/src/features/agents/store.ts";
      const ipcPath = "/src/platform/ipc.ts";
      const store = await import(storePath);
      const { commands } = await import(ipcPath);
      const file = { path: `${task.cwd}/${relPath}`, relPath, score: 1, indices: [] };
      const keep = (prompt: { text: string }) => {
        document.documentElement.dataset.sentPrompt = prompt.text;
      };
      commands.agentProviders = async () => ({ status: "ok", data: [provider] });
      commands.agentProbe = async () => ({ status: "ok", data: null });
      commands.agentChanges = async () => ({ status: "ok", data: [] });
      commands.findFiles = async () => ({ status: "ok", data: [file] });
      commands.findDirs = async () => ({ status: "ok", data: [] });
      commands.agentPrompt = async (_id: string, prompt: { text: string }) => {
        keep(prompt);
        return { status: "ok", data: null };
      };
      commands.agentCreate = async (request: { prompt: { text: string } }) => {
        keep(request.prompt);
        return { status: "ok", data: task };
      };
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [provider],
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, [{ type: "agent", text: "Done." }]]]),
        composers: new Map(),
        draft: { provider: "claude", config: {}, isolation: "local", base: null },
        docked: null,
        homeOpen: false,
        sessionLocation: "editor",
      });
      if (home) store.openHome();
      else store.openTask(task.id);
    },
    { provider, task, home, relPath },
  );
  const editor = page.getByRole("textbox", { name: "Message", exact: true });
  await editor.click();
  return { editor, list: page.getByRole("listbox", { name: "Files", exact: true }) };
}

/** The draft as stored: the editor's own text comes back without its last space. */
const draftText = (page: Page, key: string) =>
  page.evaluate(async (key) => {
    const storePath = "/src/features/agents/store.ts";
    return (await import(storePath)).composerDraft(key).text as string;
  }, key);

test("a session's subagents complete after @ and are sent as written", async ({ workbench: page }) => {
  const { editor, list } = await openComposer(page, provider, { ...task, subagentTypes: SUBAGENTS });

  await editor.pressSequentially("@");
  await expect(list.getByRole("option", { name: /review\.ts/ })).toBeVisible();
  await expect(list.getByText("Subagents", { exact: true })).toHaveCount(0);

  await editor.pressSequentially("cod");
  await expect(list.getByText("Subagents", { exact: true })).toBeVisible();
  await expect(list.getByRole("option")).toHaveText(["code-reviewerReviews a finished change for bugs", /review\.ts/]);
  await editor.press("Enter");
  await expect.poll(() => draftText(page, task.id)).toBe("@agent-code-reviewer ");
  await expect(list).toBeHidden();

  await editor.pressSequentially("then @rel");
  await expect(list.getByRole("option").first()).toHaveText("Release Notes WriterWrites the release notes");
  await editor.press("Enter");
  const written = '@agent-code-reviewer then @"Release Notes Writer (agent)" ';
  await expect.poll(() => draftText(page, task.id)).toBe(written);

  await editor.pressSequentially("please");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-sent-prompt", `${written}please`);
});

test("a new task lists the subagents its agent offered last time", async ({ workbench: page }) => {
  const { editor, list } = await openComposer(page, { ...provider, subagentTypes: SUBAGENTS }, task, { home: true });
  await editor.pressSequentially("@test");
  await list.getByRole("option", { name: /test-runner/ }).click();
  await expect.poll(() => draftText(page, "home")).toBe("@agent-test-runner ");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-sent-prompt", "@agent-test-runner");
});

test("an agent that reports no subagents gets no section", async ({ workbench: page }) => {
  const { editor, list } = await openComposer(page, provider, task);
  await editor.pressSequentially("@rev");
  await expect(list.getByRole("option")).toHaveText([/review\.ts/]);
  await expect(list.getByText("Subagents", { exact: true })).toHaveCount(0);
});

test("a file stays first unless a subagent's name starts with what was typed", async ({ workbench: page }) => {
  const subagentTypes = [{ name: "rapid-prototyper", description: "Builds a quick prototype" }, ...SUBAGENTS];
  const { editor, list } = await openComposer(page, provider, { ...task, subagentTypes }, { relPath: "api.ts" });
  const sections = list.getByText(/^(Files|Subagents)$/);

  await editor.pressSequentially("@api");
  await expect(sections).toHaveText(["Files", "Subagents"]);
  await expect(list.getByRole("option")).toHaveText([/api\.ts/, "rapid-prototyperBuilds a quick prototype"]);
  await editor.press("Enter");
  await expect.poll(() => draftText(page, task.id)).toBe("@api.ts ");

  await editor.pressSequentially("@cod");
  await expect(sections).toHaveText(["Subagents", "Files"]);
  await editor.press("Enter");
  await expect.poll(() => draftText(page, task.id)).toBe("@api.ts @agent-code-reviewer ");
});

/** Shows `text` as the session's sent message. */
const showSent = (page: Page, text: string) =>
  page.evaluate(
    async ({ id, text }) => {
      const storePath = "/src/features/agents/store.ts";
      const { useAgents } = await import(storePath);
      useAgents.setState({ entries: new Map([[id, [{ type: "user", text, attachments: [] }]]]) });
    },
    { id: task.id, text },
  );

test("a session's own subagents count before the project's", async ({ workbench: page }) => {
  const [runner, reviewer] = SUBAGENTS;
  const { editor, list } = await openComposer(
    page,
    { ...provider, subagentTypes: [reviewer!] },
    { ...task, subagentTypes: [runner!] },
  );
  await editor.pressSequentially("@r");
  await expect(list.getByRole("option")).toHaveText([/review\.ts/, "test-runnerRuns the tests that cover a change"]);

  await showSent(page, "Ask @agent-test-runner to check it");
  await expect(page.getByText("Ask @agent-test-runner to check it", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^File reference/ })).toHaveCount(0);
});

test("a sent subagent mention reads as text, not as a missing file", async ({ workbench: page }) => {
  await openComposer(page, { ...provider, subagentTypes: SUBAGENTS }, task);
  await showSent(page, 'Ask @agent-code-reviewer about @src/review.ts, then @"Release Notes Writer (agent)".');
  await expect(page.getByRole("button", { name: /^File reference/ })).toHaveText(["review.ts"]);
  await expect(page.getByText('then @"Release Notes Writer (agent)".')).toBeVisible();
});
