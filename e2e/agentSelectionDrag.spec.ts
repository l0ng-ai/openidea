import { expect, test } from "@playwright/test";
import type { AgentEntry, AgentTask } from "../src/bindings";
import type * as AgentStore from "../src/features/agents/store";

const task: AgentTask = {
  id: "tool-selection-drag",
  title: "Tool selection drag",
  status: "ready",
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

// Dragging a selection across consecutive tool call rows in a scrolled conversation must
// stay on the rows under the pointer: a scrolled flex container on WebKit maps hits on row
// gaps or side margins to unscrolled coordinates near the top, pulling off-screen rows out
// of `content-visibility: auto` and shifting the visible text.
test("dragging a selection across tool calls keeps off-screen rows untouched and text steady", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();

  const entries: AgentEntry[] = [
    ...Array.from({ length: 20 }, (_, i): AgentEntry[] => [
      { type: "user", text: `Earlier turn ${i} question`, attachments: [], steered: false },
      { type: "agent", text: `Earlier reply ${i} with some text and \`code\` snippets.` },
    ]).flat(),
    { type: "user", text: "Update both README files.", attachments: [], steered: false },
    { type: "agent", text: "Updating the English and Chinese README headings and sections." },
    {
      type: "tool",
      id: "exec-1",
      kind: "execute",
      title: "Run rg · List README files",
      command: "rg -n IDE README.md",
      description: "Run rg · List README files",
      status: "completed",
      locations: [],
      output: "README.md:1:OpenIDEA",
      diffs: [],
    },
    {
      type: "tool",
      id: "edit-1",
      kind: "edit",
      title: "Edit README.md",
      status: "completed",
      locations: ["README.md"],
      output: "",
      diffs: [
        {
          path: "README.md",
          added: 4,
          removed: 3,
          preview: { patch: "@@ -1,3 +1,4 @@\n-old\n+new\n", numbered: true, truncated: false },
        },
      ],
    },
    {
      type: "tool",
      id: "edit-2",
      kind: "edit",
      title: "Edit README.zh-CN.md",
      status: "completed",
      locations: ["README.zh-CN.md"],
      output: "",
      diffs: [
        {
          path: "README.zh-CN.md",
          added: 2,
          removed: 2,
          preview: { patch: "@@ -1,2 +1,2 @@\n-old\n+new\n", numbered: true, truncated: false },
        },
      ],
    },
    {
      type: "tool",
      id: "exec-2",
      kind: "execute",
      title: "Run git status",
      command: "git status",
      description: "Run git status",
      status: "completed",
      startedMs: 1000,
      endedMs: 4000,
      locations: [],
      output: "clean",
      diffs: [],
    },
    { type: "agent", text: "Updated both README files with the revised headings." },
  ];

  await page.evaluate(
    async ({ task, entries }) => {
      const path = "/src/features/agents/store.ts";
      const store: typeof AgentStore = await import(path);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, entries]]),
        unread: new Set(),
        docked: null,
      });
      store.openTaskInEditorLocation(task.id);
    },
    { task, entries },
  );

  const stream = page.locator("[class*='_stream_']:visible");
  const firstReply = stream.getByText("Updating the English and Chinese README headings and sections.");
  const thirdTool = stream.getByText("README.zh-CN.md");
  const lastReply = stream.getByText("Updated both README files with the revised headings.");
  await expect(lastReply).toBeVisible();
  await expect
    .poll(() => stream.evaluate((el) => el.querySelectorAll(":scope > [data-measured]:not([data-near])").length))
    .toBeGreaterThanOrEqual(10);

  const startBox = (await firstReply.boundingBox())!;
  const endBox = (await thirdTool.boundingBox())!;
  const streamBox = (await stream.boundingBox())!;
  const initialLastTop = await lastReply.evaluate((el) => el.getBoundingClientRect().top);

  const dragAndCheck = async (targetX: number) => {
    await page.mouse.move(startBox.x + 40, startBox.y + startBox.height / 2);
    await page.mouse.down();
    for (let y = startBox.y + startBox.height / 2; y <= endBox.y + endBox.height + 10; y += 6) {
      await page.mouse.move(targetX, y);
      await page.waitForTimeout(15);
      const state = await stream.evaluate((el) => {
        const sel = document.getSelection();
        const focusEl = sel?.focusNode
          ? sel.focusNode.nodeType === Node.ELEMENT_NODE
            ? (sel.focusNode as Element)
            : sel.focusNode.parentElement
          : null;
        const focusIndex = focusEl?.closest("[data-entry-index]")?.getAttribute("data-entry-index");
        const markedOffscreen = el.querySelectorAll(":scope > [data-selection]:not([data-near])").length;
        return {
          focusIndex: focusIndex ? Number(focusIndex) : null,
          markedOffscreen,
        };
      });
      if (state.focusIndex !== null) expect(state.focusIndex).toBeGreaterThanOrEqual(40);
      expect(state.markedOffscreen).toBe(0);
      const currentLastTop = await lastReply.evaluate((el) => el.getBoundingClientRect().top);
      expect(Math.abs(currentLastTop - initialLastTop)).toBeLessThanOrEqual(0.01);
    }
    await page.mouse.up();
  };

  // Drag straight through the tool cards (crossing the vertical gaps between rows)
  // and along the left margin outside the centered column.
  await dragAndCheck(startBox.x + 120);
  await dragAndCheck(streamBox.x + 10);
});
