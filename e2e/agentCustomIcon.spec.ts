import type { Locator, Page } from "@playwright/test";
import type { AgentProvider, AgentTask } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const svg = (color: string) =>
  `data:image/svg+xml;base64,${Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M8 1l7 7-7 7-7-7z" fill="${color}"/></svg>`,
  ).toString("base64")}`;
const LIGHT = svg("#7a3ff2");
const DARK = svg("#c4a5ff");

const agent = (over: Partial<AgentProvider>): AgentProvider => ({
  id: "kite",
  name: "Kite",
  command: "/opt/kite/kite acp",
  program: "/opt/kite/kite",
  args: ["acp"],
  defaultProgram: null,
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: false,
  commandReadOnlyReason: "customAgent",
  installed: true,
  env: {},
  config: [],
  commands: [],
  source: { kind: "custom" },
  ...over,
});
const files = { file: "/opt/kite/kite.svg", fileDark: "/opt/kite/kite-dark.svg", registryUrl: null };
const PROVIDERS = [
  agent({ icon: { ...files, url: LIGHT, urlDark: DARK } }),
  agent({ id: "plain", name: "Plain" }),
  agent({ id: "broken", name: "Broken", icon: { ...files, url: "data:image/svg+xml;base64,AAAA", urlDark: null } }),
];
const TASKS = PROVIDERS.map((p): AgentTask => ({
  id: `task-${p.id}`,
  title: `Task of ${p.name}`,
  provider: p.id,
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
}));

async function setUp(page: Page, theme: "light" | "dark") {
  await stubDesktop(page);
  await page.evaluate(
    async ({ theme, providers, tasks }) => {
      const themePath = "/src/workbench/theme.ts";
      const storePath = "/src/features/agents/store.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      (await import(/* @vite-ignore */ themePath)).previewTheme(theme);
      let list = providers;
      Object.assign(window.__ipc.handlers, {
        settings_get_global: () => ({}),
        agent_registry_list: () => ({ agents: [], warning: null }),
        agent_providers: () => list,
        agent_custom_set_icon: ({ id, icon }: { id: string; icon: string | null }) => {
          if (!icon) list = list.map((p) => (p.id === id ? { ...p, icon: null } : p));
          return null;
        },
      });
      const store = await import(/* @vite-ignore */ storePath);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers,
        tasks: new Map(tasks.map((t) => [t.id, t])),
        entries: new Map(tasks.map((t) => [t.id, []])),
        unread: new Set(),
        docked: null,
        homeOpen: false,
        sessionLocation: "editor",
      });
      (await import(/* @vite-ignore */ contributionsPath)).toolWindowService().show("agents", true);
    },
    { theme, providers: PROVIDERS, tasks: TASKS },
  );
}

const shown = (root: Locator) => root.locator("img:visible");

for (const theme of ["light", "dark"] as const) {
  const image = theme === "light" ? LIGHT : DARK;

  test(`an agent's own icon shows for its tasks in ${theme}, and a broken one falls back`, async ({
    workbench: page,
  }) => {
    await setUp(page, theme);
    const tree = page.getByRole("tree", { name: "Agent tasks" });
    const row = (name: string) => tree.getByRole("treeitem").filter({ hasText: `Task of ${name}` });
    await expect(shown(row("Kite"))).toHaveAttribute("src", image);
    const plain = row("Plain").locator("svg").first();
    const broken = row("Broken").locator("svg").first();
    await expect(shown(row("Broken"))).toHaveCount(0);
    expect(await broken.innerHTML()).toBe(await plain.innerHTML());
    // The same size and place as the default icon, so nothing moves.
    const [own, byDefault] = [(await shown(row("Kite")).boundingBox())!, (await plain.boundingBox())!];
    expect([own.x, own.width, own.height]).toEqual([byDefault.x, byDefault.width, byDefault.height]);

    await row("Kite").getByText("Task of Kite").click();
    const tab = page.getByRole("tab", { name: "Task of Kite", exact: true });
    await expect(shown(tab)).toHaveAttribute("src", image);
  });

  test(`Settings shows an agent's icon files in ${theme} and clears them`, async ({ workbench: page }) => {
    await setUp(page, theme);
    const settingsPath = "/src/features/settings/model/staging.ts";
    await page.evaluate(
      async (path) => (await import(/* @vite-ignore */ path)).openSettings("agents.list"),
      settingsPath,
    );
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    await expect(shown(settings.getByRole("option", { name: /Kite/ }))).toHaveAttribute("src", image);
    const kite = settings.getByRole("region", { name: "Kite" });
    await expect(shown(kite.locator("header"))).toHaveAttribute("src", image);
    const icon = kite.getByRole("textbox", { name: /^Icon:?$/ });
    await expect(icon).toHaveValue(files.file);
    await expect(kite.getByRole("textbox", { name: "Icon in dark themes" })).toHaveValue(files.fileDark);

    await kite.getByRole("button", { name: "Clear" }).first().click();
    await expect(icon).toHaveValue("");
    await settings.getByRole("button", { name: "Apply" }).click();
    await expect(shown(kite.locator("header"))).toHaveCount(0);
    expect(await ipcCalls(page, "agent_custom_set_icon")).toMatchObject([{ id: "kite", dark: false, icon: null }]);
  });
}
