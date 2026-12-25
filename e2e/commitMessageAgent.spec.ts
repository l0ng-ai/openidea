/**
 * Generate Commit Message with Agent: the button above the commit message has the agent of the
 * latest task write the message. The agent and git are stubbed at the IPC layer.
 */
import type { Page } from "@playwright/test";
import { expect, fieldText, ipcCalls, stubDesktop, stubSettingsWrites, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const PATCH =
  "diff --git a/build.gradle.kts b/build.gradle.kts\n--- a/build.gradle.kts\n+++ b/build.gradle.kts\n@@ -1 +1 @@\n-old\n+new\n";

const option = (category: string, values: string[], current: string) => ({
  id: category,
  name: category,
  description: null,
  category,
  current,
  values: values.map((value) => ({ value, name: value, description: null })),
  via: "option" as const,
});

const TASK = {
  id: "t1",
  title: "Update the build",
  status: "ready" as const,
  isolation: "local" as const,
  provider: "claude",
  model: null,
  cwd: ROOT,
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 5,
  // The user's tasks approve everything; the one that reads the diff must not.
  config: [
    option("model", ["fast", "smart"], "smart"),
    option("mode", ["default", "bypassPermissions"], "bypassPermissions"),
  ],
  commands: [],
  usage: null,
  queue: [],
};

async function stubRepositoryAndAgent(page: Page, reply: string) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, patch, task, reply }) => {
      const changes = [
        {
          path: `${root}/build.gradle.kts`,
          relPath: "build.gradle.kts",
          staged: null,
          unstaged: "modified",
          renamedFrom: null,
        },
        { path: `${root}/notes.txt`, relPath: "notes.txt", staged: null, unstaged: "untracked", renamedFrom: null },
      ];
      const storePath = "/src/features/agents/store.ts";
      const agents = await import(/* @vite-ignore */ storePath);
      const h = window.__ipc.handlers;
      h.vcs_roots = () => [{ root, operation: null, head: "main", headCommit: "1111111" }];
      h.vcs_branch_info = () => ({
        head: "main",
        headCommit: "1111111",
        upstream: null,
        ahead: 0,
        behind: 0,
        operation: null,
      });
      h.vcs_status = () => changes;
      h.vcs_pending_patch = () => patch;
      h.vcs_log = () => [{ id: "1111111", summary: "Bump the wrapper" }];
      h.agent_create = (args) => {
        const created = { ...task, id: "new", title: "Write a commit message", status: "starting", updatedMs: 9 };
        const request = args.request as { provider: string };
        // The agent ends its turn a moment later, as an event of the task would say.
        setTimeout(() => {
          agents.useAgents.setState((s: { tasks: Map<string, unknown> }) => ({
            tasks: new Map(s.tasks).set("new", { ...created, provider: request.provider, status: "ready" }),
          }));
        }, 300);
        return created;
      };
      h.agent_entries = () => [
        { type: "user", text: "Write a commit message", attachments: [] },
        { type: "agent", text: reply },
      ];
      h.agent_cancel = () => null;
      h.agent_delete = () => null;
      agents.useAgents.setState({
        loaded: true,
        error: null,
        providers: [{ id: "claude", name: "Claude", installed: true, config: [] }],
        tasks: new Map([[task.id, task]]),
        unread: new Set(),
      });
      const vcsModule = "/src/features/vcs/store.ts";
      const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
      useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
      await refreshNow();
    },
    { root: ROOT, patch: PATCH, task: TASK, reply },
  );
}

test("the agent of the latest task writes the commit message of the included changes", async ({ workbench: page }) => {
  await stubRepositoryAndAgent(page, "```\nUpdate the Gradle build\n\nBump the Kotlin plugin.\n```");
  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  const message = panel.getByRole("textbox", { name: "Commit message" });
  await expect.poll(() => fieldText(message)).toBe("");

  await panel.getByRole("button", { name: "Generate Commit Message with Agent" }).click();

  await expect.poll(() => fieldText(message)).toBe("Update the Gradle build\n\nBump the Kotlin plugin.");
  const [request] = await ipcCalls(page, "agent_create");
  const created = request!.request as {
    provider: string;
    isolation: string;
    config: unknown;
    prompt: { text: string };
  };
  expect(created).toMatchObject({ provider: "claude", isolation: "local" });
  // The model of the latest task, but in the mode that asks before editing or running anything.
  expect(created.config).toEqual([
    { id: "model", value: "smart" },
    { id: "mode", value: "default" },
  ]);
  // Only the included file's diff, and the style of the latest commits, go to the agent.
  expect(created.prompt.text).toContain("+++ b/build.gradle.kts");
  expect(created.prompt.text).toContain("- Bump the wrapper");
  // What Commit would commit: the included file only (read again before the message is filled in).
  const pending = await ipcCalls(page, "vcs_pending_patch");
  expect(pending.length).toBeGreaterThan(0);
  for (const call of pending)
    expect(call).toMatchObject({ options: expect.objectContaining({ stage: [`${ROOT}/build.gradle.kts`] }) });
  // The task ran for the message only: it is gone again, and nothing was left to read.
  expect(await ipcCalls(page, "agent_delete")).toEqual([expect.objectContaining({ task: "new" })]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a message typed while the agent works is not overwritten", async ({ workbench: page }) => {
  await stubRepositoryAndAgent(page, "Update the Gradle build");
  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  const message = panel.getByRole("textbox", { name: "Commit message" });

  await panel.getByRole("button", { name: "Generate Commit Message with Agent" }).click();
  // Once the agent has the changes, the draft they were read for is fixed.
  await expect.poll(async () => (await ipcCalls(page, "agent_create")).length).toBe(1);
  await message.fill("My own message");

  await expect(page.getByText("Commit message not replaced")).toBeVisible();
  await expect.poll(() => fieldText(message)).toBe("My own message");
});

test("a model can be chosen without choosing an agent first, and writes the message", async ({ workbench: page }) => {
  await stubRepositoryAndAgent(page, "Update the Gradle build");
  await stubSettingsWrites(page);
  const agents = [
    { id: "claude", name: "Claude", config: [option("model", ["fast", "smart"], "smart")] },
    { id: "codex", name: "Codex", config: [option("model", ["mini", "max"], "max")] },
    // Reports its models only when asked.
    { id: "gemini", name: "Gemini", config: [] },
  ].map((a) => ({ ...a, installed: true, thoughtLevels: {} }));
  const levels = { mini: [option("thought_level", ["low", "high"], "high")] };
  await page.evaluate(
    async ({ agents, levels, late }) => {
      const store = "/src/features/agents/store.ts";
      const { useAgents } = await import(/* @vite-ignore */ store);
      const h = window.__ipc.handlers;
      const providers = agents.map((a) => (a.id === "codex" ? { ...a, thoughtLevels: levels } : a));
      h.agent_providers = () => providers;
      h.agent_refresh_models = ({ provider }) => {
        const agent = providers.find((p) => p.id === provider)!;
        return {
          provider,
          config: provider === "gemini" ? [late] : agent.config,
          thoughtLevels: agent.thoughtLevels,
          refreshing: false,
          refreshedAtMs: 1,
          retryAtMs: null,
          error: null,
        };
      };
      useAgents.setState({ providers });
      const actions = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actions)).executeAction("file.settings", "vcs.commit");
    },
    { agents, levels, late: option("model", ["flash"], "flash") },
  );
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const agent = dialog.getByRole("button", { name: "Agent", exact: true });
  const model = dialog.getByRole("button", { name: "Model", exact: true });
  const effort = dialog.getByRole("button", { name: "Effort", exact: true });
  await expect(agent).toHaveText("Automatic (the agent of the latest task)");
  await expect(model).toBeEnabled();
  await expect(effort).toBeDisabled();
  // Agents are asked for their models only when the list opens.
  expect(await ipcCalls(page, "agent_refresh_models")).toEqual([]);

  await model.click();
  const models = page.getByRole("listbox", { name: "Model" });
  await expect(models.getByRole("option")).toHaveText([
    "The agent's current model",
    "fast",
    "smart",
    "mini",
    "max",
    "flash",
  ]);
  await page.keyboard.type("codex");
  await expect(models.getByRole("option")).toHaveText(["mini", "max"]);
  await page.keyboard.press("Enter");

  await expect(model).toBeFocused();
  await expect(model).toHaveText("mini");
  await expect(agent).toHaveText("Codex");
  await effort.click();
  await page.getByRole("option", { name: "low", exact: true }).click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  await panel.getByRole("button", { name: "Generate Commit Message with Agent" }).click();
  await expect.poll(async () => (await ipcCalls(page, "agent_create")).length).toBe(1);
  const [request] = await ipcCalls(page, "agent_create");
  expect(request!.request).toMatchObject({
    provider: "codex",
    config: [
      { id: "model", value: "mini" },
      { id: "thought_level", value: "low" },
    ],
  });
});

test("a provider's model writes the message without an agent", async ({ workbench: page }) => {
  await stubRepositoryAndAgent(page, "unused");
  await stubSettingsWrites(page);
  await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    h.agent_providers = () => [];
    h.agent_model_services = () => ({
      revision: "1",
      bindings: {},
      services: [
        {
          id: "s1",
          name: "Local Gateway",
          preset: "custom",
          baseUrl: "http://localhost:11434",
          protocol: "chatCompletions",
          models: [
            { id: "off", protocol: "chatCompletions", enabled: false },
            { id: "qwen3:8b", protocol: "chatCompletions", enabled: true },
            { id: "qwen3:8b", protocol: "responses", enabled: true },
          ],
          openaiPath: "v1",
          anthropicPath: "",
          geminiPath: "",
          timeoutSeconds: 12,
          apiKey: null,
          hasKey: false,
        },
      ],
    });
    h.agent_complete_prompt = () => "```\nUpdate the Gradle build\n```";
    const actions = "/src/platform/actions.ts";
    await (await import(/* @vite-ignore */ actions)).executeAction("file.settings", "vcs.commit");
  });
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const agent = dialog.getByRole("button", { name: "Agent", exact: true });
  const model = dialog.getByRole("button", { name: "Model", exact: true });

  // From the Agent list: its first enabled model is chosen with it.
  await agent.click();
  await page.getByRole("option", { name: "Local Gateway" }).click();
  await expect(agent).toHaveText("Local Gateway");
  await expect(model).toHaveText(/^qwen3:8b/);
  await expect(dialog.getByRole("button", { name: "Effort", exact: true })).toBeDisabled();
  await expect(dialog.getByText("The changes are sent straight to the provider's model")).toBeVisible();

  // From the Model list, which chooses the provider too.
  await agent.click();
  await page.getByRole("option", { name: "Automatic (the agent of the latest task)" }).click();
  await model.click();
  await page.keyboard.type("gateway");
  await expect(page.getByRole("listbox", { name: "Model" }).getByRole("option")).toHaveCount(2);
  await page.keyboard.press("Enter");
  await expect(agent).toHaveText("Local Gateway");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  await panel.getByRole("button", { name: "Generate Commit Message with Agent" }).click();
  await expect
    .poll(() => fieldText(panel.getByRole("textbox", { name: "Commit message" })))
    .toBe("Update the Gradle build");
  expect(await ipcCalls(page, "agent_create")).toEqual([]);
  expect(await ipcCalls(page, "agent_complete_prompt")).toEqual([
    expect.objectContaining({ service: "s1", model: "qwen3:8b", protocol: "chatCompletions" }),
  ]);
});
