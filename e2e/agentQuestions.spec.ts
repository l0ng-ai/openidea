import { expect, test } from "./fixtures";
import type { AgentQuestion, AgentTask } from "../src/bindings";
import type * as AgentStore from "../src/features/agents/store";
import type * as Ipc from "../src/platform/ipc";

const task: AgentTask = {
  id: "questions",
  title: "Plan the change",
  status: "needsInput",
  isolation: "local",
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
const questions: AgentQuestion[] = [
  {
    header: "Layout",
    question: "Which layout should we use?",
    multiSelect: false,
    options: [{ label: "Table", description: "One row per check", preview: "| check | result |" }],
  },
  {
    header: "Checks",
    question: "Which checks should we include? " + "Explain the checks and their expected results. ".repeat(8),
    multiSelect: true,
    options: [
      { label: "LongOption".repeat(20), description: "Description ".repeat(25), preview: null },
      { label: "Updates", description: "Check for updates", preview: null },
    ],
  },
  {
    header: "Delivery",
    question: "When should the change ship?",
    multiSelect: false,
    options: [{ label: "Today", description: "After the checks pass", preview: null }],
  },
];

for (const status of ["running", "ready"] as const) {
  test(`answers an asynchronous Codex question when ${status}`, async ({ workbench: page }) => {
    const key = JSON.stringify(["request_user_input_async", "call-1", 0]);
    await page.evaluate(
      async ({ task, status, key }) => {
        // Keep the workbench imports in the browser's Vite realm.
        const storePath = "/src/features/agents/store.ts";
        const ipcPath = "/src/platform/ipc.ts";
        const store: typeof AgentStore = await import(storePath);
        const { commands }: typeof Ipc = await import(ipcPath);
        commands.agentAnswerQuestion = async (id, question, answer) => {
          document.documentElement.dataset.asyncAnswer = JSON.stringify({ id, question, answer });
          const entries = store.useAgents.getState().entries.get(id)!;
          store.useAgents.setState({
            entries: new Map([
              [
                id,
                entries.map((entry) =>
                  entry.type === "question" ? { ...entry, chosen: "Read latest content" } : entry,
                ),
              ],
            ]),
          });
          return { status: "ok", data: null };
        };
        store.useAgents.setState({
          loaded: true,
          tasks: new Map([[task.id, { ...task, status }]]),
          entries: new Map([
            [
              task.id,
              [
                { type: "agent", text: "I can keep working while you decide." },
                {
                  type: "question",
                  id: "call-1",
                  title: "Should Retry read the latest content?",
                  chosen: null,
                  questions: [
                    {
                      answerKey: key,
                      header: "",
                      question: "Should Retry read the latest content?",
                      multiSelect: false,
                      options: [
                        { label: "Read latest content (Recommended)", description: "", preview: null },
                        { label: "Keep the original snapshot", description: "", preview: null },
                      ],
                    },
                  ],
                },
              ],
            ],
          ]),
        });
        store.openTaskInEditorLocation(task.id);
      },
      { task, status, key },
    );
    const card = page.getByRole("form", { name: "Should Retry read the latest content?" });
    await expect(card).toBeVisible();
    await card.getByRole("radio", { name: /^Read latest content/ }).check();
    if (status === "running") {
      await page.evaluate(async (id) => {
        const storePath = "/src/features/agents/store.ts";
        const { useAgents }: typeof AgentStore = await import(storePath);
        useAgents.setState((s) => ({ tasks: new Map(s.tasks).set(id, { ...s.tasks.get(id)!, status: "ready" }) }));
      }, task.id);
      await expect(card.getByRole("radio", { name: /^Read latest content/ })).toBeChecked();
    }
    await card.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute(
      "data-async-answer",
      JSON.stringify({
        id: task.id,
        question: "call-1",
        answer: JSON.stringify({ [key]: ["Read latest content (Recommended)"] }),
      }),
    );
    await expect(card).toHaveCount(0);
  });
}

for (const theme of ["dark", "light"] as const) {
  for (const width of [760, 1400]) {
    for (const count of [1, 3]) {
      test(`${count} questions at ${width}px in ${theme}`, async ({ workbench: page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(
          async ({ task, questions, theme }) => {
            const storePath = "/src/features/agents/store.ts";
            const themePath = "/src/workbench/theme.ts";
            const ipcPath = "/src/platform/ipc.ts";
            const store = await import(storePath);
            (await import(themePath)).previewTheme(theme);
            // Keep this fixture entirely local, including submission.
            (await import(ipcPath)).commands.agentRespond = async (
              _task: string,
              _permission: number,
              answer: string,
            ) => {
              document.documentElement.dataset.questionAnswer = answer;
              return { status: "ok", data: null };
            };
            store.useAgents.setState({
              loaded: true,
              tasks: new Map([[task.id, task]]),
              entries: new Map([
                [
                  task.id,
                  [{ type: "permission", id: 1, title: "Plan the change", options: [], chosen: null, questions }],
                ],
              ]),
            });
            store.openTaskInEditorLocation(task.id);
          },
          { task, questions: questions.slice(0, count), theme },
        );
        const card = page.getByRole("form", { name: "Plan the change" });
        await expect(card).toBeVisible();
        const submit = card.getByRole("button", { name: "Submit", exact: true });
        await expect(submit).toBeDisabled();
        if (count === 1) {
          await expect(card.getByRole("tablist")).toHaveCount(0);
          await expect(card.getByRole("button", { name: "Next", exact: true })).toHaveCount(0);
          await card.getByRole("radio", { name: /^Table/ }).check();
          await expect(submit).toBeEnabled();
          await card.getByRole("radio", { name: /^Other/ }).check();
          const field = card.getByPlaceholder("Type your answer");
          const height = async () => (await field.boundingBox())!.height;
          const oneLine = await height();
          await field.fill("line\n".repeat(30));
          expect(await height()).toBe(100);
          await field.fill("");
          expect(await height()).toBe(oneLine);
          // Digits are text here, not option shortcuts.
          await field.pressSequentially("1 Custom");
          await page.keyboard.press("Shift+Enter");
          await field.pressSequentially("layout");
          expect(await height()).toBeGreaterThan(oneLine);
          await page.keyboard.press("Enter");
          await expect(page.locator("html")).toHaveAttribute(
            "data-question-answer",
            JSON.stringify({ [questions[0]!.question]: ["1 Custom\nlayout"] }),
          );
          return;
        }
        const tabs = card.getByRole("tab");
        await expect(tabs).toHaveCount(3);
        await expect(card.getByRole("button", { name: "Next", exact: true })).toBeInViewport({ ratio: 1 });
        const initial = await card.boundingBox();
        await tabs.first().focus();
        await page.keyboard.press("ArrowRight");
        await expect(tabs.nth(1)).toBeFocused();
        await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
        await page.keyboard.press("Tab");
        await expect(card.getByRole("tabpanel", { name: "Checks" })).toBeFocused();
        await expect(card.getByRole("tabpanel")).toHaveCount(1);
        await expect(card.getByText("| check | result |", { exact: true })).toBeHidden();
        const geometry = await card.evaluate((el) => ({
          width: el.clientWidth,
          scroll: el.scrollWidth,
          panelWidth: el.querySelector('[role="tabpanel"][aria-hidden="false"]')!.clientWidth,
          panelScroll: el.querySelector('[role="tabpanel"][aria-hidden="false"]')!.scrollWidth,
        }));
        expect(geometry.scroll).toBe(geometry.width);
        expect(geometry.panelScroll).toBe(geometry.panelWidth);
        await card.getByRole("checkbox", { name: /^LongOption/ }).check();
        const panels = card.getByRole("tabpanel", { name: "Checks" }).locator("..");
        await panels.evaluate((el) => (el.scrollTop = el.scrollHeight));
        await expect(tabs.nth(1)).toBeInViewport({ ratio: 1 });
        await card.getByRole("button", { name: "Next", exact: true }).click();
        await expect(card.getByRole("tabpanel", { name: "Delivery" })).toBeFocused();
        expect(
          await card
            .getByRole("tabpanel", { name: "Delivery" })
            .locator("..")
            .evaluate((el) => el.scrollTop),
        ).toBe(0);
        await card.getByRole("radio", { name: /^Today/ }).check();
        await card.getByRole("button", { name: "Previous", exact: true }).click();
        await expect(card.getByRole("tabpanel", { name: "Checks" })).toBeFocused();
        await expect(card.getByRole("checkbox", { name: /^LongOption/ })).toBeChecked();
        await tabs.nth(1).focus();
        await page.keyboard.press("Home");
        await expect(tabs.first()).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(card.getByRole("tabpanel", { name: "Layout" })).toBeFocused();
        await page.keyboard.press("1");
        // Picking an option answers the single-select question: the next one opens, focused.
        await expect(card.getByRole("tabpanel", { name: "Checks" })).toBeFocused();
        await expect(submit).toBeEnabled();
        expect((await card.boundingBox())!.height).toBeCloseTo(initial!.height, 0);
        await submit.focus();
        await page.keyboard.press("Enter");
        await expect(page.locator("html")).toHaveAttribute(
          "data-question-answer",
          JSON.stringify({
            [questions[0]!.question]: ["Table"],
            [questions[1]!.question]: [questions[1]!.options[0]!.label],
            [questions[2]!.question]: ["Today"],
          }),
        );
      });
    }
  }
}

test("a long agent form scrolls above the composer instead of being cut off", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1000, height: 520 });
  const fields = Array.from({ length: 5 }, (_, q) => ({
    name: `q${q + 1}`,
    title: `Question ${q + 1}`,
    kind: "choice" as const,
    required: true,
    options: Array.from({ length: 4 }, (_, o) => ({ value: `a${o + 1}`, label: `Answer ${q + 1}.${o + 1}` })),
  }));
  await page.evaluate(
    async ({ task, fields }) => {
      const storePath = "/src/features/agents/store.ts";
      const store: typeof AgentStore = await import(storePath);
      store.useAgents.setState({
        loaded: true,
        tasks: new Map([[task.id, task]]),
        entries: new Map([
          [
            task.id,
            [{ type: "permission", id: 1, title: "Plan the change", options: [], chosen: null, form: { fields } }],
          ],
        ]),
      });
      store.openTaskInEditorLocation(task.id);
    },
    { task, fields },
  );
  const card = page.getByRole("form", { name: "Plan the change" });
  await expect(card).toBeVisible();
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(composer).toBeInViewport();
  for (let q = 1; q <= 5; q++) {
    const last = card.getByRole("radio", { name: `Answer ${q}.4` });
    await last.scrollIntoViewIfNeeded();
    const box = (await last.boundingBox())!;
    const hit = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest("label")?.textContent ?? null,
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    );
    expect(hit).toContain(`Answer ${q}.4`);
    await last.check();
  }
  const submit = card.getByRole("button", { name: "Submit", exact: true });
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeEnabled();
});

for (const theme of ["light", "dark"] as const) {
  for (const width of [760, 1400]) {
    test(`settled long choices wrap without truncation at ${width}px in ${theme}`, async ({ workbench: page }) => {
      await page.setViewportSize({ width, height: 800 });
      const longQuestion =
        "When creating a worktree for a nested repository inside an open parent folder, where should new worktrees be placed by default?";
      const longChoice =
        "Keep current default location; rely on auto-exclusion (Recommended) and verify workspace git roots stay isolated";
      const shortQuestion = "Update existing workspace settings?";
      const shortChoice = "Yes, migrate open projects automatically on startup with a backup";
      const multiChoice =
        "Compact table with per-repo status; Verify clean index, exclude nested target, and validate git version; Next minor release";
      await page.evaluate(
        async ({ task, theme, longQuestion, longChoice, shortQuestion, shortChoice, multiChoice }) => {
          const storePath = "/src/features/agents/store.ts";
          const themePath = "/src/workbench/theme.ts";
          const store: typeof AgentStore = await import(storePath);
          (await import(themePath)).previewTheme(theme);
          store.useAgents.setState({
            loaded: true,
            tasks: new Map([[task.id, { ...task, status: "ready" }]]),
            entries: new Map([
              [
                task.id,
                [
                  { type: "user", text: "Configure nested worktrees.", attachments: [] },
                  {
                    type: "permission",
                    id: 1,
                    title: longQuestion,
                    options: [
                      { id: "submit", name: "Submit", kind: "allow_once" },
                      { id: "cancel", name: "Cancel", kind: "reject_once" },
                    ],
                    questions: [
                      { header: "Worktree location", question: longQuestion, multiSelect: false, options: [] },
                    ],
                    chosen: longChoice,
                  },
                  {
                    type: "permission",
                    id: 2,
                    title: shortQuestion,
                    options: [{ id: "submit", name: "Submit", kind: "allow_once" }],
                    questions: [{ header: "", question: shortQuestion, multiSelect: false, options: [] }],
                    chosen: shortChoice,
                  },
                  {
                    type: "permission",
                    id: 3,
                    title: "Please answer the following questions.",
                    options: [],
                    questions: [
                      { header: "Layout", question: "Which layout should we use?", multiSelect: false, options: [] },
                      { header: "Checks", question: "Which checks should run?", multiSelect: true, options: [] },
                      { header: "Delivery", question: "When should it ship?", multiSelect: false, options: [] },
                    ],
                    chosen: multiChoice,
                  },
                ],
              ],
            ]),
          });
          store.openTaskInEditorLocation(task.id);
        },
        { task, theme, longQuestion, longChoice, shortQuestion, shortChoice, multiChoice },
      );

      const longRegion = page.getByRole("region", { name: longQuestion });
      await expect(longRegion).toBeVisible();
      const longAnswer = longRegion.getByText(longChoice, { exact: true });
      await expect(longAnswer).toBeVisible();

      const answerBox = await longAnswer.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          whiteSpace: style.whiteSpace,
          textOverflow: style.textOverflow,
          height: el.getBoundingClientRect().height,
          lineHeight: parseFloat(style.lineHeight),
        };
      });
      expect(answerBox.scrollWidth).toBeLessThanOrEqual(answerBox.clientWidth);
      expect(answerBox.whiteSpace).toBe("pre-wrap");
      expect(answerBox.textOverflow).not.toBe("ellipsis");
      if (width === 760) expect(answerBox.height).toBeGreaterThan(answerBox.lineHeight * 1.5);

      // Expanding the long question reveals the full wrapped text cleanly without horizontal overflow.
      const summary = longRegion.locator("summary");
      await summary.focus();
      await page.keyboard.press("Enter");
      const expandedPrompt = longRegion.locator("[class*='_questionRecordContext_']").getByText(longQuestion);
      await expect(expandedPrompt).toBeVisible();
      const promptMetrics = await expandedPrompt.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      expect(promptMetrics.scrollWidth).toBeLessThanOrEqual(promptMetrics.clientWidth);

      // Short question stays inline without a fold.
      const shortRegion = page.getByRole("region", { name: shortQuestion });
      await expect(shortRegion.locator("details")).toHaveCount(0);
      await expect(shortRegion.getByText(shortChoice, { exact: true })).toBeVisible();

      // Multi-question choice wraps cleanly and expands to list all 3 questions.
      const multiRegion = page.getByRole("region", { name: "Please answer the following questions." });
      await expect(multiRegion.getByText(multiChoice, { exact: true })).toBeVisible();
      await multiRegion.locator("summary").click();
      await expect(multiRegion.getByText("Which layout should we use?")).toBeVisible();
      await expect(multiRegion.getByText("Which checks should run?")).toBeVisible();
      await expect(multiRegion.getByText("When should it ship?")).toBeVisible();
    });

    test(`renders Markdown tables in question cards without horizontal card overflow at ${width}px in ${theme}`, async ({
      workbench: page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const markdownQuestion = [
        "Re-scanned `acme-api` for merged local branches.",
        "",
        "| # | Repo | Branch | Remote Branch | Worktree | PR | Merged At |",
        "|---:|---|---|---|---|---:|---|",
        "| 1 | acme-api | `fix/scroll-position` | `origin/fix/scroll-position` | `/dev/acme-api` | #412 | 2026-12-09 |",
        "",
        "**#1** is dirty. What would you like to do?",
      ].join("\n");
      await page.evaluate(
        async ({ task, theme, markdownQuestion }) => {
          const storePath = "/src/features/agents/store.ts";
          const themePath = "/src/workbench/theme.ts";
          const ipcPath = "/src/platform/ipc.ts";
          const store = await import(storePath);
          (await import(themePath)).previewTheme(theme);
          (await import(ipcPath)).commands.agentRespond = async (
            _task: string,
            _permission: number,
            answer: string | null,
          ) => {
            document.documentElement.dataset.questionAnswer = answer ?? "";
            return { status: "ok", data: null };
          };
          store.useAgents.setState({
            loaded: true,
            tasks: new Map([[task.id, task]]),
            entries: new Map([
              [
                task.id,
                [
                  {
                    type: "permission",
                    id: 1,
                    title: markdownQuestion,
                    options: [
                      { id: "submit", name: "Submit", kind: "allow_once" },
                      { id: "cancel", name: "Cancel", kind: "reject_once" },
                    ],
                    chosen: null,
                    questions: [
                      {
                        header: "Question",
                        question: markdownQuestion,
                        multiSelect: false,
                        options: [
                          { label: "Cancel (delete nothing) (Recommended)", description: "", preview: null },
                          { label: "Delete anyway", description: "", preview: null },
                        ],
                      },
                    ],
                  },
                ],
              ],
            ]),
          });
          store.openTaskInEditorLocation(task.id);
        },
        { task, theme, markdownQuestion },
      );

      const card = page.getByRole("form", { name: markdownQuestion });
      await expect(card).toBeVisible();
      const table = card.locator("table");
      await expect(table).toBeVisible();
      await expect(table.locator("th")).toHaveCount(7);
      await expect(table.locator("td code").first()).toHaveText("fix/scroll-position");
      await expect(card.locator("strong")).toHaveText("#1");

      const geometry = await card.evaluate((el) => ({
        cardWidth: el.clientWidth,
        cardScroll: el.scrollWidth,
      }));
      expect(geometry.cardScroll).toBeLessThanOrEqual(geometry.cardWidth);

      await card.getByRole("radio", { name: /^Cancel \(delete nothing\)/ }).check();
      await card.getByRole("button", { name: "Submit", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-question-answer",
        JSON.stringify({ [markdownQuestion]: ["Cancel (delete nothing) (Recommended)"] }),
      );
    });
  }
}

test("hovering an option keeps the conversation scrolled to a multi-line answer", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.evaluate(
    async ({ task, question }) => {
      const storePath = "/src/features/agents/store.ts";
      const store: typeof AgentStore = await import(storePath);
      store.useAgents.setState({
        loaded: true,
        tasks: new Map([[task.id, task]]),
        entries: new Map([
          [
            task.id,
            [
              { type: "agent", text: "An earlier reply.\n\n".repeat(20) },
              { type: "permission", id: 1, title: "Plan the change", options: [], chosen: null, questions: [question] },
            ],
          ],
        ]),
      });
      store.openTaskInEditorLocation(task.id);
    },
    { task, question: questions[0]! },
  );
  const card = page.getByRole("form", { name: "Plan the change" });
  await card.getByRole("radio", { name: /^Other/ }).check();
  const field = card.getByPlaceholder("Type your answer");
  await field.fill("line\n".repeat(30));
  const submit = card.getByRole("button", { name: "Submit", exact: true });
  await submit.scrollIntoViewIfNeeded();
  const before = (await submit.boundingBox())!.y;
  // Move the real pointer: locator.hover() would scroll the option into view by itself.
  for (const name of [/^Table/, /^Other/]) {
    const box = (await card.getByRole("radio", { name }).boundingBox())!;
    expect(box.y).toBeGreaterThan(0);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  }
  expect((await submit.boundingBox())!.y).toBe(before);
});
