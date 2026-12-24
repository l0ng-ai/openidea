/** Conversation layout tokens: a theme plugin's CSS variables set the column width, message spacing and line height. */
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
  capabilities: { fork: true, rollback: true, steer: true, images: true },
};

const REPLY = [
  "First paragraph with enough words that it wraps across a couple of lines in the conversation column.",
  "",
  "Second paragraph.",
  "",
  "- one",
  "- two",
  "",
  "```ts",
  "const a = 1;",
  "```",
  "",
  "After the code.",
].join("\n");

/** What the plugin host accepts in a theme's `tokens`: any `--name` CSS variable. */
const THEME_TOKENS = {
  "--agent-conversation-width": "1000px",
  "--agent-chat-line-height": "1.7",
  "--agent-chat-line-height-phone": "1.85",
  "--agent-chat-stream-padding": "20px",
  "--agent-chat-row-gap": "20px",
  "--agent-chat-process-gap": "12px",
  "--agent-chat-block-gap": "12px",
  "--agent-chat-list-gap": "2px",
  "--agent-chat-head-gap": "6px",
  "--agent-chat-agent-gap": "6px",
  "--agent-chat-bubble-padding-y": "10px",
  "--agent-chat-bubble-padding-x": "14px",
  "--agent-chat-code-padding-y": "12px",
  "--agent-chat-code-padding-x": "14px",
};

async function openConversation(page: Page) {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  await page.evaluate(
    async ({ task, text }) => {
      // Paths go through variables: knip can't resolve these browser-absolute URLs.
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([
          [
            task.id,
            [
              {
                type: "user",
                text: "Show the layout",
                attachments: [],
                sentMs: 0,
                doneMs: 1,
                steered: false,
              },
              { type: "agent", text },
            ],
          ],
        ]),
        unread: new Set(),
        docked: null,
      });
      store.openTaskInEditorLocation(task.id);
    },
    { task: TASK, text: REPLY },
  );
  const stream = page.locator("[class*='_stream_']:visible").first();
  await expect(stream.locator("[data-measured]").first()).toBeAttached();
  return stream;
}

/** Computed layout of the conversation: reply text, user bubble, headers, width and the stream. */
function measure(page: Page) {
  return page
    .locator("[class*='_stream_']:visible")
    .first()
    .evaluate((root) => {
      const reply = root.querySelector<HTMLElement>("[class*='_markdown_']")!;
      const bubble = root.querySelector<HTMLElement>("[class*='_user_']")!;
      const head = root.querySelector<HTMLElement>("[class*='_messageHead_']")!;
      const agent = root.querySelector<HTMLElement>("[class*='_agentMessage_']")!;
      const row = root.querySelector<HTMLElement>("[class*='_conversationRow_']")!;
      const composer = document.querySelector<HTMLElement>("[class*='_composerArea_']")!;
      const style = getComputedStyle(reply);
      const bubbleStyle = getComputedStyle(bubble);
      const pre = getComputedStyle(reply.querySelector("pre")!);
      return {
        lineHeight: Number.parseFloat(style.lineHeight) / Number.parseFloat(style.fontSize),
        bubbleLineHeight: Number.parseFloat(bubbleStyle.lineHeight) / Number.parseFloat(bubbleStyle.fontSize),
        paragraphGap: Number.parseFloat(getComputedStyle(reply.querySelector("p")!).marginBottom),
        listGap: Number.parseFloat(getComputedStyle(reply.querySelector("li + li")!).marginTop),
        codeGap: Number.parseFloat(getComputedStyle(reply.querySelector("[class*='_codeBlock_']")!).marginBottom),
        codePaddingY: Number.parseFloat(pre.paddingTop),
        codePaddingX: Number.parseFloat(pre.paddingLeft),
        bubblePaddingY: Number.parseFloat(bubbleStyle.paddingTop),
        bubblePaddingX: Number.parseFloat(bubbleStyle.paddingLeft),
        headGap: Number.parseFloat(getComputedStyle(head).marginBottom),
        agentGap: Number.parseFloat(getComputedStyle(agent).rowGap),
        streamPadding: Number.parseFloat(getComputedStyle(root).paddingTop),
        rowWidth: Math.round(row.getBoundingClientRect().width),
        composerMaxWidth: Number.parseFloat(getComputedStyle(composer).maxWidth),
      };
    });
}

test("a theme's tokens set the conversation width, spacing and line height", async ({ page }) => {
  await openConversation(page);
  const before = await measure(page);
  expect(before.lineHeight).toBeCloseTo(1.4, 2);
  expect(before.bubbleLineHeight).toBeCloseTo(1.4, 2);
  expect(before.paragraphGap).toBe(8);
  expect(before.listGap).toBe(0);
  expect(before.codeGap).toBe(8);
  expect(before.codePaddingY).toBe(8);
  expect(before.codePaddingX).toBe(10);
  expect(before.bubblePaddingY).toBe(6);
  expect(before.bubblePaddingX).toBe(10);
  expect(before.headGap).toBe(4);
  expect(before.agentGap).toBe(4);
  expect(before.streamPadding).toBe(12);
  expect(before.rowWidth).toBe(900);
  expect(before.composerMaxWidth).toBe(924);

  // A theme plugin's tokens, applied as the plugin host does (`applyPluginTheme`).
  await page.evaluate(async (tokens) => {
    const runtimePath = "/src/features/plugins/themeRuntime.ts";
    const { pluginThemeCss } = await import(runtimePath);
    const style = document.createElement("style");
    style.id = "openidea-plugin-theme";
    style.textContent = pluginThemeCss({ id: "layout-test", name: "Layout Test", kind: "light", tokens });
    document.head.appendChild(style);
    document.documentElement.dataset.pluginTheme = "test/layout-test";
  }, THEME_TOKENS);

  const after = await measure(page);
  expect(after.lineHeight).toBeCloseTo(1.7, 2);
  expect(after.bubbleLineHeight).toBeCloseTo(1.7, 2);
  expect(after.paragraphGap).toBe(12);
  expect(after.listGap).toBe(2);
  expect(after.codeGap).toBe(12);
  expect(after.codePaddingY).toBe(12);
  expect(after.codePaddingX).toBe(14);
  expect(after.bubblePaddingY).toBe(10);
  expect(after.bubblePaddingX).toBe(14);
  expect(after.headGap).toBe(6);
  expect(after.agentGap).toBe(6);
  expect(after.streamPadding).toBe(20);
  expect(after.rowWidth).toBe(1000);
  expect(after.composerMaxWidth).toBe(1024);

  // The phone layout reads its own line-height token (1.55 at the defaults).
  await page.evaluate(() => {
    document.documentElement.dataset.formFactor = "phone";
  });
  await expect.poll(async () => (await measure(page)).lineHeight).toBeCloseTo(1.85, 2);

  // Dropping the theme brings the built-in layout back.
  await page.evaluate(() => {
    document.getElementById("openidea-plugin-theme")?.remove();
    delete document.documentElement.dataset.pluginTheme;
  });
  await expect.poll(async () => (await measure(page)).lineHeight).toBeCloseTo(1.55, 2);
  expect((await measure(page)).rowWidth).toBe(900);
});

test("Wide is never narrower than a theme's normal column", async ({ page }) => {
  await page.setViewportSize({ width: 2200, height: 900 });
  await openConversation(page);
  await page
    .locator("[data-testid='session-header']:visible")
    .getByRole("button", { name: "Wide", exact: true })
    .click();
  await expect.poll(async () => (await measure(page)).rowWidth).toBe(1300);
  await page.evaluate(() => document.documentElement.style.setProperty("--agent-conversation-width", "1500px"));
  await expect.poll(async () => (await measure(page)).rowWidth).toBe(1500);
});

test("hides the chat width buttons when a theme's normal column, in any unit, is wider than the panel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await openConversation(page);
  const wide = page.getByTestId("session-header").getByRole("button", { name: "Wide", exact: true });
  const setColumn = (width: string) =>
    page.evaluate((width) => {
      const root = document.documentElement;
      root.style.setProperty("--agent-conversation-width", width);
      root.setAttribute("data-plugin-theme", width);
    }, width);
  await expect(wide).toBeVisible();
  await setColumn("200em");
  await expect(wide).toBeHidden();
  await setColumn("60em");
  await expect(wide).toBeVisible();
});
