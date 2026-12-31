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

test("fixed composer toolbar and Home project bar follow the IDE interface font scale", async ({ page }) => {
  await boot(page);
  await page.evaluate(async () => {
    const ipcPath = "/src/platform/ipc.ts";
    const storePath = "/src/features/agents/store.ts";
    const { commands } = await import(ipcPath);
    const store = await import(storePath);
    const models = {
      id: "model",
      category: "model",
      name: "Model",
      description: null,
      current: "atlas",
      via: "option",
      values: [
        { value: "atlas", name: "Atlas 4.5", description: null },
        { value: "swift", name: "Swift 2", description: null },
      ],
    };
    const provider = {
      id: "codex",
      name: "Codex",
      command: "codex",
      program: "codex",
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
      source: { kind: "builtin" },
      config: [models],
      thoughtLevels: { atlas: [], swift: [] },
    };
    commands.agentProviders = async () => ({ status: "ok", data: [provider] });
    store.useAgents.setState({
      loaded: true,
      error: null,
      providers: [provider],
      tasks: new Map([
        [
          "t1",
          {
            id: "t1",
            title: "Task t1",
            status: "ready",
            isolation: "local",
            provider: "codex",
            model: "atlas",
            cwd: "/dev/acme-api",
            branch: null,
            base: null,
            baseCommit: null,
            error: null,
            createdMs: 0,
            updatedMs: 0,
            config: [models],
            commands: [],
            usage: null,
            queue: [],
            capabilities: { fork: true, rollback: true, steer: true, images: true },
            automation: {
              automationId: "auto-1",
              automationName: "Nightly Triage",
              runId: "run-1",
              runNumber: 1,
              triggerKind: "scheduled",
              unread: false,
            },
          },
        ],
      ]),
      entries: new Map([["t1", [{ type: "agent", text: "Hello" }]]]),
      unread: new Set(),
      docked: null,
      sessionLocation: "editor",
      draft: { ...store.useAgents.getState().draft, provider: "codex", config: { model: "atlas" }, isolation: "local" },
    });
    store.openHome();
  });

  // Custom Agent chat font (20px) with default interface font (13px).
  await page.evaluate(async () => {
    const projectPath = "/src/platform/project.ts";
    const { useProject } = await import(projectPath);
    const settings = useProject.getState().settings;
    useProject.setState({
      settings: {
        ...settings,
        appearance: { ...settings?.appearance, useCustomFont: false, uiFontSize: 13 },
        agents: {
          ...settings?.agents,
          chatUseUiFont: false,
          chatFontSize: 20,
          chatFontFamily: "Maple Mono NF CN",
        },
      },
    });
  });

  const home = page.locator("[class*='_home_']").first();
  await home.waitFor();
  const homeSelectors = {
    editor: "[class*='_home_'] .cm-editor",
    toolbar: "[class*='_home_'] [data-composer-toolbar]",
    chip: "[class*='_home_'] [data-composer-toolbar] button[aria-label='Model']",
    where: "[class*='_home_'] [class*='_where_']",
  };
  await expect
    .poll(() => fontSizes(page, homeSelectors))
    .toEqual({
      editor: "20px",
      toolbar: "12px",
      chip: "12px",
      where: "12px",
    });

  // Switching Appearance to a custom UI font size updates the fixed chrome along with popups.
  await setSettings(page, {
    uiFontSize: 15,
    editorFontSize: 13,
    chatUseUiFont: false,
    chatFontSize: 20,
    codeUseDefaultFont: true,
    codeFontSize: 13,
  });
  await expect
    .poll(() => fontSizes(page, homeSelectors))
    .toEqual({
      editor: "20px",
      toolbar: "14px",
      chip: "14px",
      where: "14px",
    });

  // Docked session composer keeps the same interface scale for its toolbar while chat stays at 20px.
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    store.dockTask("t1");
  });
  const session = page.locator("[class*='_session_']").first();
  await session.waitFor();
  await expect
    .poll(() =>
      fontSizes(page, {
        p: "[class*='_session_'] [class*='_markdown_'] p",
        editor: "[class*='_session_'] .cm-editor",
        toolbar: "[class*='_session_'] [data-composer-toolbar]",
        chip: "[class*='_session_'] [data-composer-toolbar] button[aria-label='Model']",
        provenance: "[class*='_session_'] [data-testid='automation-provenance-banner']",
        provenanceButton: "[class*='_session_'] [data-testid='automation-provenance-banner'] button",
      }),
    )
    .toEqual({
      p: "20px",
      editor: "20px",
      toolbar: "14px",
      chip: "14px",
      provenance: "14px",
      provenanceButton: "15px",
    });
});

test.describe("phone Agent typography", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 402, height: 874 },
    screen: { width: 402, height: 874 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
  });

  test("ignores desktop Agent chat and code font sizes on phones so headers, banners, and replies stay legible", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-form-factor", "phone");
    await page.getByRole("navigation", { name: "Tool Windows" }).getByRole("button", { name: "Agents" }).tap();
    await setSettings(page, {
      uiFontSize: 13,
      editorFontSize: 13,
      chatUseUiFont: false,
      chatFontSize: 22,
      codeUseDefaultFont: false,
      codeFontSize: 20,
    });
    await page.evaluate(
      async ({ reply }) => {
        const workspacePath = "/src/platform/phoneWorkspace.ts";
        const storePath = "/src/features/agents/store.ts";
        const { useActiveWorkspace } = await import(workspacePath);
        const store = await import(storePath);
        useActiveWorkspace.setState({
          current: {
            key: "orbit:checkout-api",
            name: "checkout-api",
            path: "/work/checkout-api",
            displayPath: "/work/checkout-api",
            hostId: "orbit",
            hostName: "Orbit VM",
            branch: "fix/retry-backoff",
            transport: "iroh",
            open: true,
            pinned: false,
            synced: 0,
            openedAtMs: 0,
          },
        });
        const task = {
          id: "t-phone",
          title: "Nightly PR Triage",
          status: "ready" as const,
          isolation: "local" as const,
          provider: "copilot",
          model: null,
          cwd: "/work/checkout-api",
          branch: "fix/retry-backoff",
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
          automation: {
            automationId: "auto-1",
            automationName: "Nightly PR Triage",
            runId: "run-14",
            runNumber: 14,
            triggerKind: "scheduled" as const,
            unread: false,
          },
        };
        store.useAgents.setState({
          loaded: true,
          error: null,
          providers: [],
          tasks: new Map([[task.id, task]]),
          entries: new Map([[task.id, [{ type: "agent", text: reply }]]]),
          unread: new Set(),
        });
        store.dockTask(task.id);
      },
      { reply: REPLY },
    );

    const detail = page.locator("[data-phone-detail]");
    await detail.locator("[class*='_markdown_'] p").first().waitFor();
    await expect
      .poll(() =>
        fontSizes(page, {
          facts: "[data-phone-detail] [class*='_facts_']",
          provenance: "[data-phone-detail] [data-testid='automation-provenance-banner']",
          p: "[data-phone-detail] [class*='_markdown_'] p",
          inline: "[data-phone-detail] [class*='_markdown_'] :not(pre) > code",
          pre: "[data-phone-detail] [class*='_markdown_'] pre code",
          composer: "[data-phone-detail] [data-agent-composer] .cm-editor",
        }),
      )
      .toEqual({
        facts: "12px",
        provenance: "12px",
        p: "15px",
        inline: "13px",
        pre: "13px",
        composer: "15px",
      });

    const bannerBox = (await detail.getByTestId("automation-provenance-banner").boundingBox())!;
    const openBtnBox = (await detail.getByRole("button", { name: "Open Automation" }).boundingBox())!;
    expect(openBtnBox.x + openBtnBox.width).toBeLessThanOrEqual(bannerBox.x + bannerBox.width + 1);
  });
});
