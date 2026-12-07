/** Session Pull Requests, Issues, References, and Artifacts surfaced above the agent composer. */
import type { AgentEntry, AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const TASK: AgentTask = {
  id: "session-assets-task",
  title: "Storage session pooling",
  provider: "copilot",
  model: "claude-sonnet-4",
  status: "ready",
  isolation: "local",
  cwd: "/dev/acme-api",
  projectRoot: "/dev/acme-api",
  branch: "feat/session-pooling",
  base: "main",
  baseCommit: null,
  error: null,
  createdMs: 1_763_250_000_000,
  updatedMs: 1_763_250_120_000,
  config: [],
  commands: [],
  usage: null,
  queue: [],
};

const ENTRIES: AgentEntry[] = [
  {
    type: "user",
    text: "Investigate [Issue #418: Connection pool contention under burst traffic](https://github.com/acme/acme-api/issues/418) and draft a migration report.",
    attachments: [],
    sentMs: 1_763_250_010_000,
    doneMs: 1_763_250_090_000,
    steered: false,
  },
  {
    type: "tool",
    id: "tool-issue",
    title: 'gh issue create -R acme/acme-api --title "Track session lease renewal metrics"',
    kind: "execute",
    status: "completed",
    locations: [],
    output: "https://github.com/acme/acme-api/issues/512\n",
    diffs: [],
  },
  {
    type: "tool",
    id: "tool-doc",
    title: "Write architecture-overview.md",
    kind: "edit",
    status: "completed",
    locations: ["/dev/acme-api/docs/architecture-overview.md"],
    output: null,
    diffs: [{ path: "/dev/acme-api/docs/architecture-overview.md", added: 64, removed: 0 }],
  },
  {
    type: "agent",
    text: [
      "Opened PRs and wrote the architecture summary:",
      "- [#510 feat(pool): add bounded session lease cache](https://github.com/acme/acme-api/pull/510)",
      "- [#511 chore(metrics): export pool saturation histogram](https://github.com/acme/acme-api/pull/511)",
      "- Context commit [a4f91c2](https://github.com/acme/acme-api/commit/a4f91c2890123456) and [Discussion #309: Async pool sizing](https://github.com/acme/acme-api/discussions/309)",
      "- Live telemetry: [Datadog Dashboard: Pool Latency (abc-def-123)](https://app.datadoghq.com/dashboard/abc-def-123)",
      "- Referenced `specs/api-spec.pdf` and `docs/migration-plan.docx`.",
    ].join("\n"),
  },
];

test("surfaces session pull requests, issues, references, and artifacts above the composer", async ({
  workbench: page,
}) => {
  await page.evaluate(
    async ({ task, entries }) => {
      const storePath = "/src/features/agents/store.ts";
      const ipcPath = "/src/platform/ipc.ts";
      const store = await import(storePath);
      const { commands } = await import(ipcPath);
      commands.agentChanges = async () => ({ status: "ok", data: [] });
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, entries]]),
        composers: new Map(),
        unread: new Set(),
        docked: null,
        sessionLocation: "editor",
      });
      store.openTask(task.id);
    },
    { task: TASK, entries: ENTRIES },
  );

  const bar = page.getByRole("toolbar", { name: "Session resources" });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole("button", { name: "2 Pull Requests" })).toBeVisible();
  await expect(bar.getByRole("button", { name: /Reference/ })).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "5 Resources" })).toBeVisible();

  // Open Resources popup (Issues + Websites + Files), insert a Markdown artifact mention into the CodeMirror composer, then dismiss one item.
  await bar.getByRole("button", { name: "5 Resources" }).click();
  const dialog = page.getByRole("dialog", { name: "Resources" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Issues")).toBeVisible();
  await expect(dialog.getByText("#512")).toBeVisible();
  await expect(dialog.getByText("Websites")).toBeVisible();
  await expect(dialog.getByText("Files")).toBeVisible();

  const mdRow = dialog.getByRole("button", { name: "architecture-overview.md" }).locator("..");
  await mdRow.hover();
  await mdRow.getByRole("button", { name: "Add to Message" }).click();
  await expect(dialog).toHaveCount(0);

  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(box).toContainText("architecture-overview.md");
  await expect
    .poll(() =>
      page.evaluate(async (id) => {
        const storePath = "/src/features/agents/store.ts";
        return (await import(storePath)).composerDraft(id).text;
      }, TASK.id),
    )
    .toBe("@docs/architecture-overview.md ");

  await bar.getByRole("button", { name: "5 Resources" }).click();
  const dialogAfter = page.getByRole("dialog", { name: "Resources" });
  const webRow = dialogAfter.getByRole("button", { name: /Datadog Dashboard: Pool Latency/ }).locator("..");
  await webRow.hover();
  await webRow.getByRole("button", { name: "Remove" }).click();
  await expect(bar.getByRole("button", { name: "4 Resources" })).toBeVisible();
});

test("shows the open error instead of a blank preview when opening an unreadable out-of-workspace SKILL.md", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const ipcPath = "/src/platform/ipc.ts";
    const modesPath = "/src/features/viewers/markdown/modes.ts";
    const ctrlPath = "/src/editor/core/controller.ts";
    const store = await import(storePath);
    const ipc = await import(ipcPath);
    const modes = await import(modesPath);
    const { editorController } = await import(ctrlPath);
    ipc.commands.agentChanges = async () => ({ status: "ok", data: [] });
    const backend = editorController().manager.backend;
    const origOpen = backend.open.bind(backend);
    backend.open = async (path: string) => {
      if (path.endsWith("/SKILL.md")) {
        throw new Error(`No such file: ${path}`);
      }
      return origOpen(path);
    };
    const task = {
      id: "external-skill-task",
      title: "Inspect global skill",
      provider: "copilot",
      model: "claude-sonnet-4",
      status: "ready" as const,
      isolation: "local" as const,
      cwd: "/dev/acme-api",
      projectRoot: "/dev/acme-api",
      branch: null,
      base: null,
      baseCommit: null,
      error: null,
      createdMs: 1_763_250_000_000,
      updatedMs: 1_763_250_120_000,
      config: [],
      commands: [],
      usage: null,
      queue: [],
    };
    const entries = [
      {
        type: "tool" as const,
        id: "tool-skill-edit",
        title: "Update SKILL.md",
        kind: "edit" as const,
        status: "completed" as const,
        locations: ["/external/.freehand/skills/demo/SKILL.md"],
        output: null,
        diffs: [],
      },
    ];
    localStorage.setItem("openidea.markdown.defaultMode", "preview");
    modes.useMarkdownModes.setState({ fallback: "preview", byTab: {} });
    store.useAgents.setState({
      loaded: true,
      error: null,
      providers: [],
      tasks: new Map([[task.id, task]]),
      entries: new Map([[task.id, entries]]),
      composers: new Map(),
      unread: new Set(),
      docked: null,
      sessionLocation: "editor",
    });
    store.openTask(task.id);
  });

  const bar = page.getByRole("toolbar", { name: "Session references and artifacts" });
  await bar.getByRole("button", { name: "1 Artifact" }).click();
  const dialog = page.getByRole("dialog", { name: "Artifacts" });
  await dialog.getByRole("button", { name: "SKILL.md" }).click();

  await expect(page.getByText("Cannot open file")).toBeVisible();
  await expect(page.getByText("No such file: /external/.freehand/skills/demo/SKILL.md")).toBeVisible();
});
