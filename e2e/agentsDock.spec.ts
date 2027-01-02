/** Agent conversation tabs in the Agents tool window and drag & drop between it and the editor. */
import { expect, test, type Page } from "@playwright/test";

const TASK = {
  id: "t1",
  title: "Repro task",
  status: "ready" as const,
  isolation: "local" as const,
  provider: "codex",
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

/** Seeds tasks in the agents store (no backend in plain-browser mode) and docks the first. */
async function seedAndDock(page: Page, tasks = [TASK]) {
  await page.evaluate(async (seed) => {
    // Paths go through variables: knip can't resolve these browser-absolute URLs.
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    store.useAgents.setState({
      loaded: true,
      error: null,
      providers: [],
      tasks: new Map(seed.map((task) => [task.id, task])),
      unread: new Set(),
      docked: null,
    });
    store.dockTask(seed[0]!.id);
  }, tasks);
  await page.locator("span[title='Repro task']").first().waitFor();
}

test("switches docked chats and reopens a closed tab from history without opening editor tabs", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  await page.getByRole("treeitem", { name: "README.md", exact: true }).dblclick();
  const editor = page.getByRole("tablist", { name: "Editor tabs" });
  await expect(editor.getByRole("tab", { name: "README.md" })).toBeVisible();
  const second = { ...TASK, id: "t2", title: "Review tests" };
  await seedAndDock(page, [TASK, second]);

  const tabs = page.getByRole("tablist", { name: "Agent sessions" });
  const firstTab = tabs.getByRole("tab", { name: TASK.title });
  const secondTab = tabs.getByRole("tab", { name: second.title });
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const history = page.getByRole("button", { name: "Agent sessions", exact: true });
  const tasks = page.getByRole("tree", { name: "Agent tasks" });
  await message.fill("Draft for the first task");
  await history.click();
  await tasks.getByText(second.title, { exact: true }).click();
  await expect(secondTab).toHaveAttribute("aria-selected", "true");
  await message.fill("Draft for the second task");
  await firstTab.click();
  await expect(message).toHaveText("Draft for the first task");
  await firstTab.press("ArrowRight");
  await expect(secondTab).toBeFocused();
  await expect(message).toHaveText("Draft for the second task");

  await tabs.getByRole("button", { name: "Close Tab" }).last().click();
  await expect(secondTab).toHaveCount(0);
  await expect(firstTab).toHaveAttribute("aria-selected", "true");
  await history.press("Enter");
  const search = page.getByRole("textbox", { name: "Search tasks" });
  await expect(search).toBeFocused();
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(message).toHaveText("Draft for the second task");
  await history.click();
  await tasks.getByText(TASK.title, { exact: true }).click();
  await expect(firstTab).toHaveAttribute("aria-selected", "true");
  await expect(tabs.getByRole("tab")).toHaveCount(2);

  await page.getByRole("button", { name: "New Agent Task", exact: true }).click();
  const newTask = tabs.getByRole("tab", { name: "New Agent Task" });
  await expect(newTask).toHaveAttribute("aria-selected", "true");
  await firstTab.click();
  await firstTab.press("ArrowLeft");
  await expect(newTask).toHaveAttribute("aria-selected", "true");
  await expect(newTask).toBeFocused();
  await page.keyboard.press("Delete");
  await expect(newTask).toHaveCount(0);
  await expect(secondTab).toBeFocused();
  await page.keyboard.press("Meta+w");
  await expect(secondTab).toHaveCount(0);
  await expect(firstTab).toBeFocused();
  await page.keyboard.press("Meta+w");
  await expect(tasks).toBeVisible();
  await expect(editor.getByRole("tab")).toHaveCount(1);
  await expect(editor.getByRole("tab", { name: "README.md" })).toHaveAttribute("aria-selected", "true");
});

test("drags the docked conversation back onto the editor", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  // An editor pane, so the session tab has a content drop target to land on.
  await page.getByRole("treeitem", { name: "README.md", exact: true }).dblclick();
  await page.getByRole("tab", { name: "README.md" }).waitFor();
  await seedAndDock(page);

  const title = page.locator("span[title='Repro task']").first();
  const to = await page.getByRole("tabpanel").first().boundingBox();
  const from = await title.boundingBox();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, {
    steps: 10,
  });
  await page.mouse.up();

  await expect(
    page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name: "Repro task" }),
  ).toBeVisible();
  await expect(page.getByRole("tree", { name: "Agent tasks" })).toBeVisible();
});

test("drags the docked conversation back onto the empty editor", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  // Docking closes the session tab; with no other tabs the editor is empty and
  // must still take the drop (regression: the empty state had no drop target).
  await seedAndDock(page);
  await expect(page.locator("[data-editor-area] [role='tabpanel']")).toHaveCount(0);

  const title = page.locator("span[title='Repro task']").first();
  const to = await page.getByText("Drop files here to open them").boundingBox();
  const from = await title.boundingBox();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, {
    steps: 10,
  });
  await page.mouse.up();

  await expect(
    page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name: "Repro task" }),
  ).toBeVisible();
});

test("docks a session tab dropped on the tool window", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  await page.getByRole("treeitem", { name: "README.md", exact: true }).dblclick();
  await page.getByRole("tab", { name: "README.md" }).waitFor();
  await page.evaluate(async (task) => {
    const storePath = "/src/features/agents/store.ts";
    const modelPath = "/src/features/agents/model.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const store = await import(storePath);
    const { TOOL_WINDOW } = await import(modelPath);
    const { toolWindowService } = await import(contributionsPath);
    store.useAgents.setState({
      loaded: true,
      error: null,
      providers: [],
      tasks: new Map([[task.id, task]]),
      unread: new Set(),
      docked: null,
    });
    toolWindowService().show(TOOL_WINDOW, true);
    store.openTask(task.id);
  }, TASK);
  const tab = page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name: "Repro task" });
  await tab.waitFor();
  const to = await page.getByRole("tree", { name: "Agent tasks" }).boundingBox();
  const from = await tab.boundingBox();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, {
    steps: 10,
  });
  await page.mouse.up();

  // Docked: the tab closes and the tool window gives itself to the conversation.
  await expect(tab).toHaveCount(0);
  await expect(page.getByRole("tree", { name: "Agent tasks" })).toHaveCount(0);
  await expect(page.locator("span[title='Repro task']").first()).toBeVisible();
});

test("Delete edits the file after opening a conversation in the tool window", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  await page.getByRole("treeitem", { name: "README.md", exact: true }).dblclick();
  await page.getByRole("tab", { name: "README.md" }).waitFor();
  await page.evaluate(async (task) => {
    const storePath = "/src/features/agents/store.ts";
    const modelPath = "/src/features/agents/model.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const store = await import(storePath);
    const { TOOL_WINDOW } = await import(modelPath);
    const { toolWindowService } = await import(contributionsPath);
    store.useAgents.setState({
      loaded: true,
      error: null,
      providers: [],
      tasks: new Map([[task.id, task]]),
      unread: new Set(),
      docked: null,
      sessionLocation: "toolWindow",
    });
    toolWindowService().show(TOOL_WINDOW, true);
  }, TASK);
  await page.getByRole("tree", { name: "Agent tasks" }).getByText("Repro task").click();
  await expect(page.locator("span[title='Repro task']").first()).toBeVisible();
  await expect(page.getByRole("tree", { name: "Agent tasks" })).toHaveCount(0);

  const line = page
    .getByRole("textbox", { name: /README/ })
    .locator(".cm-line")
    .first();
  await line.click();
  await page.keyboard.press("Home");
  const text = (await line.textContent())!;
  await page.keyboard.press("Delete");
  await expect(line).toHaveText(text.slice(1));
  await expect(page.getByRole("dialog", { name: "Delete Agent Task" })).toHaveCount(0);
});

async function dockSwarm(page: Page, fullRoster = false) {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  await seedAndDock(page);
  await page.evaluate(
    async ({ task, fullRoster }) => {
      const storePath = "/src/features/agents/store.ts";
      const swarmPath = "/src/features/agents/swarm.ts";
      const { useAgents } = await import(storePath);
      const { useSwarms } = await import(swarmPath);
      const members = [
        { name: "coordinator", task: task.id, provider: "codex", readSeq: 1 },
        {
          name: "research",
          task: "t2",
          provider: "codex",
          briefSeq: 1,
          readSeq: 2,
        },
        ...(fullRoster
          ? [
              {
                name: "verifier",
                task: "t3",
                provider: "codex",
                briefSeq: 3,
                owns: "Review the scheduler findings",
              },
              {
                name: "runtime",
                task: "t4",
                provider: "codex",
                removed: true,
                owns: "Trace startup",
              },
            ]
          : []),
      ];
      const swarm = {
        id: "s1",
        title: "Architecture",
        coordinator: task.id,
        state: "running",
        members,
      };
      const brief = {
        seq: 1,
        timeMs: 25,
        author: "coordinator",
        mentions: ["research"],
        text: "@research inspect the project",
      };
      const posts = [
        brief,
        {
          seq: 2,
          timeMs: 30,
          author: "research",
          mentions: ["coordinator"],
          text: "@coordinator Found the scheduler in runtime.ts. See #1.",
        },
        {
          seq: 3,
          timeMs: 35,
          author: "coordinator",
          mentions: ["all"],
          text: "@all Verify the scheduler before review.",
        },
      ];
      useSwarms.setState({
        swarms: new Map([[swarm.id, swarm]]),
        posts: new Map([[swarm.id, posts]]),
      });
      useAgents.setState({
        entries: new Map([
          [
            task.id,
            [
              {
                type: "user",
                text: "Inspect the project",
                attachments: [],
                sentMs: 1,
                doneMs: 10,
              },
              { type: "agent", text: "Which package?" },
              {
                type: "user",
                text: "All of them",
                attachments: [],
                sentMs: 20,
                doneMs: 30,
              },
              { type: "agent", text: "Research is inspecting the project." },
              {
                type: "user",
                text: "Any news?",
                attachments: [],
                sentMs: 35,
                doneMs: 40,
              },
              { type: "agent", text: "Still investigating." },
            ],
          ],
        ]),
        tasks: new Map(
          members.map((m) => [
            m.task,
            {
              ...task,
              id: m.task,
              title: m.name,
              swarm: { swarmId: swarm.id, member: m.name },
            },
          ]),
        ),
      });
    },
    { task: TASK, fullRoster },
  );
}

test("opens one Swarm editor from the coordinator and member while chat stays docked", async ({ page }) => {
  await dockSwarm(page);

  const editors = page.locator("[data-editor-area]");
  const open = page.getByRole("button", { name: "Open Swarm", exact: true });
  const tab = editors.getByRole("tab", { name: "Swarm · Architecture" });
  await page
    .locator("[data-message]")
    .filter({ hasText: "Research is inspecting the project." })
    .getByRole("button", { name: "View Swarm · 1 member" })
    .click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(editors.getByRole("region", { name: "Swarm" })).toBeVisible();
  await expect(page.locator("span[title='coordinator']").first()).toBeVisible();
  await open.click();
  await expect(tab).toHaveCount(1);

  await editors.getByRole("tab", { name: /Members/ }).click();
  await editors.getByRole("button", { name: /research/ }).click();
  await expect(page.locator("span[title='research']").first()).toBeVisible();
  await open.click();
  await expect(tab).toHaveCount(1);
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(editors.getByText("Unread by research", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Agent sessions" }).click();
  const tree = page.getByRole("tree", { name: "Agent tasks" });
  await expect(tree.getByText("Running", { exact: true })).toBeVisible();
  await expect(tree.getByText("Ready to Review", { exact: true })).toHaveCount(0);
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const { useAgents } = await import(storePath);
    const tasks = new Map(useAgents.getState().tasks);
    tasks.set("t2", {
      ...useAgents.getState().tasks.get("t2"),
      status: "needsInput",
    });
    useAgents.setState({ tasks });
  });
  await expect(tree.getByText("Needs Input", { exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const { useAgents } = await import(storePath);
    const tasks = new Map(useAgents.getState().tasks);
    tasks.set("t2", {
      ...useAgents.getState().tasks.get("t2"),
      status: "ready",
    });
    useAgents.setState({ tasks });
    const swarmPath = "/src/features/agents/swarm.ts";
    const { onSwarmEvent, useSwarms } = await import(swarmPath);
    onSwarmEvent({
      type: "swarm",
      swarm: { ...useSwarms.getState().swarms.get("s1"), state: "done" },
    });
  });
  await expect(tree.getByText("Ready to Review", { exact: true })).toBeVisible();
});

for (const theme of ["light", "dark"] as const) {
  test(`searches the board, follows member reports and replays mentions in ${theme}`, async ({ page }, info) => {
    await dockSwarm(page, true);
    await page.evaluate(async (theme) => {
      const path = "/src/workbench/theme.ts";
      await (await import(path)).setTheme(theme);
    }, theme);
    if (theme === "dark") await page.setViewportSize({ width: 940, height: 740 });
    await page.getByRole("button", { name: "Open Swarm", exact: true }).click();
    const panel = page.getByRole("region", { name: "Swarm", exact: true });
    await expect(panel.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    await expect(panel.getByText("Inspect the project", { exact: true })).toBeVisible();
    await panel.getByRole("tab", { name: /Board/ }).click();
    const posts = panel.locator("[data-seq]");
    const search = panel.getByRole("textbox", { name: "Search posts" });
    await expect(panel.getByText("Unread by coordinator")).toBeVisible();
    await search.fill("scheduler");
    await expect(posts).toHaveCount(2);
    await panel.getByLabel("Filter by sender", { exact: true }).click();
    await page.getByRole("option", { name: "research", exact: true }).click();
    await panel.getByLabel("Filter by recipient", { exact: true }).click();
    await page.getByRole("option", { name: "coordinator", exact: true }).click();
    await expect(posts).toHaveCount(1);
    await expect(posts.first()).toHaveAttribute("data-seq", "2");
    await search.fill("missing phrase");
    await expect(panel.getByText("No matching posts")).toBeVisible();
    await panel.getByRole("tab", { name: /Members/ }).click();
    const members = panel.getByRole("textbox", { name: "Search members" });
    await members.fill("research");
    await expect(panel.getByRole("button", { name: "Open conversation with research" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Open conversation with coordinator" })).toHaveCount(0);
    await members.fill("");
    const removed = panel.getByRole("button", { name: /Removed/ });
    await expect(removed).toHaveAttribute("aria-expanded", "false");
    await removed.click();
    await expect(panel.getByRole("button", { name: "Open conversation with runtime" })).toBeVisible();
    await removed.click();
    await expect(panel.getByRole("button", { name: "Open conversation with coordinator" })).toBeVisible();
    await panel.screenshot({
      path: info.outputPath("members-" + theme + ".png"),
    });
    await panel.getByRole("button", { name: "Show post #2 on board" }).click();
    await expect(panel.locator('[data-seq="2"]')).toBeFocused();
    await expect(posts).toHaveCount(3);
    await panel.screenshot({
      path: info.outputPath("board-" + theme + ".png"),
    });
    await panel.getByRole("tab", { name: "Graph" }).click();
    await panel.getByRole("button", { name: "Mentions", exact: true }).click();
    const graph = panel.getByRole("img", { name: "Member mentions" });
    const timeline = panel.getByRole("slider", { name: "Post timeline" });
    await expect(timeline).toHaveValue("3");
    await panel.getByRole("checkbox", { name: "Hide inactive members" }).check();
    await expect(graph.locator("text").filter({ hasText: "runtime" })).toHaveCount(0);
    await panel.getByRole("checkbox", { name: "Hide inactive members" }).uncheck();
    await expect(graph.locator("desc")).toContainText("coordinator → @all (1)");
    await panel.getByRole("checkbox", { name: "Expand @all" }).check();
    await expect(graph.locator("desc")).toContainText("coordinator → research (2)");
    await panel.getByRole("button", { name: "Previous post" }).click();
    await expect(timeline).toHaveValue("2");
    await expect(graph.locator("desc")).toContainText("coordinator → research (1)");
    await panel.getByRole("button", { name: "Play posts" }).click();
    await expect(timeline).toHaveValue("3");
    await timeline.focus();
    await page.keyboard.press("Home");
    await expect(timeline).toHaveValue("1");
    await panel.getByRole("button", { name: "Live", exact: true }).click();
    await expect(timeline).toHaveValue("3");
    await page.evaluate(async () => {
      const path = "/src/features/agents/swarm.ts";
      (await import(path)).onSwarmEvent({
        type: "swarmPost",
        swarm: "s1",
        post: {
          seq: 4,
          timeMs: 42,
          author: "research",
          mentions: ["coordinator"],
          text: "@coordinator Checks passed.",
        },
      });
    });
    await expect(timeline).toHaveValue("4");
    await panel.screenshot({
      path: info.outputPath("graph-" + theme + ".png"),
    });
    await panel.getByRole("button", { name: "Show post #4 on board" }).click();
    await expect(panel.locator('[data-seq="4"]')).toBeFocused();
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`follows tracked tasks through overview, hive and board in ${theme}`, async ({ page }, info) => {
    await dockSwarm(page, true);
    await page.evaluate(async (theme) => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(themePath)).setTheme(theme);
      const path = "/src/features/agents/swarm.ts";
      const { onSwarmEvent } = await import(path);
      const report = (seq: number, text: string, workItems: unknown[]) =>
        onSwarmEvent({
          type: "swarmPost",
          swarm: "s1",
          post: { seq, author: "coordinator", mentions: [], timeMs: seq * 60000, text, workItems },
        });
      const audit = {
        id: "audit",
        thread: "Runtime",
        title: "Map scheduler",
        state: "blocked",
        owner: "research",
        waitingOn: "verifier",
        summary: "Waiting for review",
      };
      report(4, "Work assigned", [
        audit,
        {
          id: "check",
          thread: "Verification",
          title: "Verify trace",
          state: "done",
          owner: "verifier",
          summary: "Trace verified",
        },
      ]);
      report(5, "**Review** the report. See #2.\n\n- trace\n- `runtime.ts`\n- notes\n- checks\n- follow-up", [
        { ...audit, state: "inReview", waitingOn: null, summary: "Ready for review" },
      ]);
    }, theme);
    if (theme === "dark") await page.setViewportSize({ width: 940, height: 740 });
    await page.getByRole("button", { name: "Open Swarm", exact: true }).click();
    const panel = page.getByRole("region", { name: "Swarm", exact: true });
    await expect(panel.getByText("1 of 2 tasks done", { exact: false })).toBeVisible();
    await expect(panel.getByText("In review", { exact: true })).toBeVisible();
    await panel.screenshot({ path: info.outputPath("overview-" + theme + ".png") });
    await panel.getByRole("button", { name: "verifier", exact: true }).click();
    await expect(panel.getByText("1 of 1 tasks done", { exact: false })).toBeVisible();
    await panel.getByRole("tab", { name: "Graph" }).click();
    await expect(panel.getByRole("button", { name: "Hive", exact: true })).toHaveAttribute("aria-pressed", "true");
    await panel.getByRole("button", { name: "Previous post" }).click();
    await expect(panel.locator("line title").filter({ hasText: "Runtime → Verification" })).toHaveCount(1);
    await panel.screenshot({ path: info.outputPath("hive-" + theme + ".png") });
    await panel.getByRole("button", { name: "Next post" }).click();
    await expect(panel.locator("line title").filter({ hasText: "Runtime → Verification" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Open thread Runtime" }).click();
    await expect(panel.getByRole("button", { name: /Runtime.*0\/1/ })).toHaveAttribute("aria-expanded", "true");
    await panel
      .getByRole("button", { name: /Map scheduler/ })
      .last()
      .click();
    const row = panel.locator('[data-seq="5"]');
    await expect(row).toBeFocused();
    await expect(row.locator("strong").filter({ hasText: "Review" })).toBeVisible();
    await row.getByRole("button", { name: "Show more" }).click();
    await expect(row.locator("li").filter({ hasText: "follow-up" })).toBeVisible();
    await row.getByRole("link", { name: "#2" }).click();
    await expect(panel.locator('[data-seq="2"]')).toBeFocused();
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`opens a changed line from an inline agent diff in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 740 });
    await page.goto("/");
    await page.getByRole("tree", { name: "Project" }).waitFor();
    const path = TASK.cwd + "/src/limits.ts";
    await page.evaluate(
      async ({ task, path, theme }) => {
        const storePath = "/src/features/agents/store.ts";
        const backendPath = "/src/editor/core/backend.ts";
        const themePath = "/src/workbench/theme.ts";
        await (await import(themePath)).setTheme(theme);
        const store = await import(storePath);
        (await import(backendPath))
          .docBackend()
          .files.set(path, "// Request limits\n\nexport const maxLength = 1000;\n");
        const entry = {
          type: "tool",
          id: "edit",
          kind: "edit",
          status: "completed",
          title: "Edit limits.ts",
          locations: [path],
          output: null,
          diffs: [
            {
              path,
              added: 1,
              removed: 1,
              preview: {
                numbered: true,
                truncated: false,
                patch: "@@ -3 +3 @@\n-export const maxLength = 4000;\n+export const maxLength = 1000;\n",
              },
            },
          ],
        };
        const entries = [
          { type: "user", text: "Reduce the request limit to 1000.", attachments: [], steered: false },
          { type: "thought", text: "Checking limits." },
          entry,
          { type: "agent", text: "Updated the request limit." },
        ];
        store.useAgents.setState({
          loaded: true,
          error: null,
          providers: [],
          tasks: new Map([[task.id, task]]),
          entries: new Map([[task.id, entries]]),
          unread: new Set(),
          docked: null,
        });
        store.dockTask(task.id);
      },
      { task: TASK, path, theme },
    );
    const line = page.getByRole("button").filter({ hasText: "maxLength = 1000" });
    await expect(line).toBeHidden();
    await page.locator("summary").filter({ hasText: "limits.ts" }).press("Enter");
    await expect(line).toBeVisible();
    await expect(line.locator(".tok-keyword").first()).toBeVisible();
    await line.focus();
    await line.press("Enter");
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const contributionsPath = "/src/workbench/contributions.ts";
          return (await import(contributionsPath)).editorService().activeCursor();
        }),
      )
      .toMatchObject({ path, line: 2, col: 0 });
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`shows command writes outside the folded process in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 740 });
    await page.goto("/");
    await page.getByRole("tree", { name: "Project" }).waitFor();
    const path = TASK.cwd + "/song.txt";
    await page.evaluate(
      async ({ task, theme, path }) => {
        const storePath = "/src/features/agents/store.ts";
        const backendPath = "/src/editor/core/backend.ts";
        const themePath = "/src/workbench/theme.ts";
        await (await import(themePath)).setTheme(theme);
        (await import(backendPath)).docBackend().files.set(path, "Midnight\nCity lights\n");
        const store = await import(storePath);
        const run = {
          type: "tool",
          kind: "execute",
          title: "Run python3",
          status: "completed",
          locations: [],
          output: null,
          diffs: [],
        };
        const entries = [
          { type: "user", text: "Save the lyrics to a file.", attachments: [], steered: false },
          { ...run, id: "first", status: "failed" },
          { ...run, id: "second" },
          { type: "agent", text: "Saved the lyrics." },
        ];
        store.useAgents.setState({
          loaded: true,
          error: null,
          providers: [],
          tasks: new Map([[task.id, task]]),
          entries: new Map([[task.id, entries]]),
          unread: new Set(),
          docked: null,
        });
        store.dockTask(task.id);
      },
      { task: TASK, theme, path },
    );
    await expect(page.getByText("Saved the lyrics.").first()).toBeVisible();
    await expect(page.getByText("Changes this turn")).toHaveCount(0);
    await page.evaluate(
      async ({ id, path }) => {
        const storePath = "/src/features/agents/store.ts";
        const { useAgents } = await import(storePath);
        const entries = [...useAgents.getState().entries.get(id)];
        entries[0] = {
          ...entries[0],
          turnDiffs: [
            {
              path,
              afterToolId: "second",
              added: 2,
              removed: 0,
              preview: { numbered: true, truncated: false, patch: "@@ -0,0 +1,2 @@\n+Midnight\n+City lights\n" },
            },
          ],
        };
        useAgents.setState({ entries: new Map([[id, entries]]) });
      },
      { id: TASK.id, path },
    );
    const card = page.locator('[data-entry-index="1"][data-entry-end="2"] summary').filter({ hasText: "song.txt" });
    await expect(card).toBeVisible();
    await expect(page.getByText("Changes this turn")).toHaveCount(0);
    const line = page.getByRole("button").filter({ hasText: "City lights" });
    await expect(line).toBeHidden();
    await card.press("Enter");
    await expect(line).toBeVisible();
    await page.evaluate(async (id) => {
      const storePath = "/src/features/agents/store.ts";
      const { useAgents } = await import(storePath);
      const entries = [...useAgents.getState().entries.get(id)];
      entries.splice(3, 0, { ...entries[2], id: "third", title: "Run pwd" });
      useAgents.setState({ entries: new Map([[id, entries]]) });
    }, TASK.id);
    await expect(page.locator('[data-entry-index="3"]').first()).toContainText("pwd");
    await expect(card).toBeVisible();
    await expect(line).toBeVisible();
    await card.press("Enter");
    await expect(line).toBeHidden();
    await card.press("Enter");
    await expect(line).toBeVisible();
    await line.press("Enter");
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const contributionsPath = "/src/workbench/contributions.ts";
          return (await import(contributionsPath)).editorService().activeCursor();
        }),
      )
      .toMatchObject({ path, line: 1, col: 0 });
  });
}
