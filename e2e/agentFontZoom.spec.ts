import { expect, test, type Page } from "@playwright/test";

const makeTask = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Task ${id}`,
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
  ...extra,
});

const REPLY = ["Hello chat sentence here.", "", "Inline `code` here.", "", "```ts", "const a = 1;", "```"].join("\n");

async function boot(page: Page) {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
}

async function seed(page: Page, tasks: unknown[], entries: Record<string, unknown[]>) {
  await page.evaluate(
    async ({ tasks, entries }) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map((tasks as Array<{ id: string }>).map((t) => [t.id, t])),
        entries: new Map(Object.entries(entries)),
        unread: new Set(),
        docked: null,
      });
    },
    { tasks, entries },
  );
}

async function setSettings(
  page: Page,
  {
    uiFontSize,
    editorFontSize,
    wheelZoom = true,
    chatUseUiFont,
    chatFontSize,
    codeUseDefaultFont,
    codeFontSize,
  }: {
    uiFontSize: number;
    editorFontSize: number;
    wheelZoom?: boolean;
    chatUseUiFont: boolean;
    chatFontSize: number;
    codeUseDefaultFont: boolean;
    codeFontSize: number;
  },
) {
  await page.evaluate(
    async ({
      uiFontSize,
      editorFontSize,
      wheelZoom,
      chatUseUiFont,
      chatFontSize,
      codeUseDefaultFont,
      codeFontSize,
    }) => {
      const projectPath = "/src/platform/project.ts";
      const { useProject } = await import(projectPath);
      const settings = useProject.getState().settings;
      useProject.setState({
        settings: {
          ...settings,
          appearance: { ...settings?.appearance, useCustomFont: true, uiFontSize },
          editor: {
            ...settings?.editor,
            fontSize: editorFontSize,
            general: { ...settings?.editor?.general, wheelZoom },
          },
          agents: {
            ...settings?.agents,
            chatUseUiFont,
            chatFontSize,
            chatFontFamily: "Maple Mono NF CN",
            codeUseDefaultFont,
            codeFontSize,
            codeFontFamily: "Hack",
          },
        },
      });
    },
    { uiFontSize, editorFontSize, wheelZoom, chatUseUiFont, chatFontSize, codeUseDefaultFont, codeFontSize },
  );
}

const fontSizes = (page: Page, selectors: Record<string, string>) =>
  page.evaluate((selectors) => {
    const values: Record<string, string> = {};
    for (const [name, selector] of Object.entries(selectors)) {
      const el = document.querySelector<HTMLElement>(selector);
      values[name] = el ? getComputedStyle(el).fontSize : "missing";
    }
    return values;
  }, selectors);

test("a docked Agent conversation shows its font size indicator and ignores the main font sizes", async ({ page }) => {
  await boot(page);
  await seed(page, [makeTask("t1")], { t1: [{ type: "agent", text: REPLY }] });
  await setSettings(page, {
    uiFontSize: 18,
    editorFontSize: 30,
    chatUseUiFont: false,
    chatFontSize: 16,
    codeUseDefaultFont: false,
    codeFontSize: 20,
  });
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    store.dockTask("t1");
  });

  const session = page.locator("[class*='_session_']").first();
  const p = session.locator("[class*='_markdown_'] p").first();
  await p.waitFor();
  const selectors = {
    root: "[class*='_session_']",
    p: "[class*='_session_'] [class*='_markdown_'] p",
    inline: "[class*='_session_'] [class*='_markdown_'] :not(pre) > code",
    pre: "[class*='_session_'] [class*='_markdown_'] pre code",
    header: "[class*='_session_'] [class*='_sessionHeader_']",
  };
  await expect
    .poll(() => fontSizes(page, selectors))
    .toEqual({
      root: "16px",
      p: "16px",
      inline: "15px",
      pre: "20px",
      header: "15px",
    });

  // Ctrl+wheel zooms the conversation and shows the current effective size.
  await session.locator("[class*='_stream_']").first().dispatchEvent("wheel", {
    ctrlKey: true,
    deltaY: -100,
    bubbles: true,
    cancelable: true,
  });
  const indicator = session.getByRole("group", { name: "Agent font size" });
  await expect(indicator.getByRole("status")).toHaveText("Font size: 17 px");
  await expect(indicator).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() => fontSizes(page, selectors))
    .toEqual({
      root: "17px",
      p: "17px",
      inline: "16px",
      pre: "21px",
      header: "15px",
    });

  await indicator.getByRole("button", { name: "Reset Font Size" }).click();
  await expect(indicator).toBeHidden();
  await expect
    .poll(() => fontSizes(page, selectors))
    .toEqual({
      root: "16px",
      p: "16px",
      inline: "15px",
      pre: "20px",
      header: "15px",
    });

  // Changing Appearance/Editor font sizes does not override the dedicated Agent sizes.
  await setSettings(page, {
    uiFontSize: 11,
    editorFontSize: 12,
    chatUseUiFont: false,
    chatFontSize: 16,
    codeUseDefaultFont: false,
    codeFontSize: 20,
  });
  await expect
    .poll(() => fontSizes(page, selectors))
    .toEqual({
      root: "16px",
      p: "16px",
      inline: "15px",
      pre: "20px",
      header: "15px",
    });

  // Default code font stays at the default code size rather than borrowing the interface size.
  await setSettings(page, {
    uiFontSize: 18,
    editorFontSize: 30,
    chatUseUiFont: true,
    chatFontSize: 13,
    codeUseDefaultFont: true,
    codeFontSize: 13,
  });
  await expect
    .poll(() => fontSizes(page, selectors))
    .toEqual({
      root: "18px",
      p: "18px",
      inline: "17px",
      pre: "13px",
      header: "17px",
    });
});

test("a Parallel Comparison tile follows the dedicated Agent fonts and shows the indicator", async ({ page }) => {
  await boot(page);
  const task = makeTask("a1", {
    batch: { id: "b1", role: "attempt", index: 0, count: 2, label: "Claude" },
  });
  await seed(page, [task], { a1: [{ type: "agent", text: REPLY }] });
  await setSettings(page, {
    uiFontSize: 18,
    editorFontSize: 30,
    chatUseUiFont: false,
    chatFontSize: 16,
    codeUseDefaultFont: false,
    codeFontSize: 20,
  });
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    store.openComparison("b1");
  });

  const root = page.locator("[class*='_root_']:has([class*='_markdown_'] p)").first();
  await root.locator("[class*='_markdown_'] p").first().waitFor();
  const selectors = {
    root: "[class*='_root_']:has([class*='_markdown_'] p)",
    p: "[class*='_root_']:has([class*='_markdown_'] p) [class*='_markdown_'] p",
    inline: "[class*='_root_']:has([class*='_markdown_'] p) [class*='_markdown_'] :not(pre) > code",
    pre: "[class*='_root_']:has([class*='_markdown_'] p) [class*='_markdown_'] pre code",
    headerTitle: "[class*='_root_']:has([class*='_markdown_'] p) [class*='_headerTitle_']",
  };
  await expect
    .poll(() => fontSizes(page, selectors))
    .toEqual({
      root: "16px",
      p: "16px",
      inline: "15px",
      pre: "20px",
      headerTitle: "16px",
    });

  await root.locator("[class*='_stream_']").first().dispatchEvent("wheel", {
    ctrlKey: true,
    deltaY: -100,
    bubbles: true,
    cancelable: true,
  });
  const indicator = root.getByRole("group", { name: "Agent font size" });
  await expect(indicator.getByRole("status")).toHaveText("Font size: 17 px");
  await expect
    .poll(() => fontSizes(page, selectors))
    .toEqual({
      root: "17px",
      p: "17px",
      inline: "16px",
      pre: "21px",
      headerTitle: "16px",
    });
  await indicator.getByRole("button", { name: "Reset Font Size" }).click();
  await expect(indicator).toBeHidden();
  await expect
    .poll(() => fontSizes(page, selectors))
    .toEqual({
      root: "16px",
      p: "16px",
      inline: "15px",
      pre: "20px",
      headerTitle: "16px",
    });
});

test("the Agent home surface shows the font size indicator", async ({ page }) => {
  await boot(page);
  await seed(page, [makeTask("t1")], { t1: [] });
  await setSettings(page, {
    uiFontSize: 18,
    editorFontSize: 30,
    chatUseUiFont: false,
    chatFontSize: 16,
    codeUseDefaultFont: false,
    codeFontSize: 20,
  });
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    store.setSessionLocation("editor");
    store.openHome();
  });

  const home = page.locator("[class*='_home_']").first();
  await home.waitFor();
  const editor = home.locator(".cm-editor").first();
  await expect(editor).toHaveCSS("font-size", "16px");

  await home.dispatchEvent("wheel", {
    ctrlKey: true,
    deltaY: -100,
    bubbles: true,
    cancelable: true,
  });
  const indicator = home.getByRole("group", { name: "Agent font size" });
  await expect(indicator.getByRole("status")).toHaveText("Font size: 17 px");
  await expect(editor).toHaveCSS("font-size", "17px");
  await indicator.getByRole("button", { name: "Reset Font Size" }).click();
  await expect(indicator).toBeHidden();
  await expect(editor).toHaveCSS("font-size", "16px");
});
