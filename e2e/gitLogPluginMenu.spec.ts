import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.GIT_LOG_PLUGIN_EVIDENCE;

async function openGitLogWithPlugin(page: Page, theme: "light" | "dark" = "light") {
  await page.setViewportSize({ width: 1200, height: 800 });
  await stubDesktop(page);
  await page.evaluate(async (mode) => {
    const primary = "/dev/acme-api";
    const linked = "/dev/acme-web";
    const tipA = "a".repeat(40);
    const tipB = "b".repeat(40);
    const h = window.__ipc.handlers;
    h.vcs_roots = () =>
      [
        { root: primary, head: "main" },
        { root: linked, head: "release" },
      ].map((repo) => ({ ...repo, operation: null, headCommit: repo.root === primary ? tipA : tipB }));
    h.vcs_branch_info = ({ repo }) => ({
      head: repo === linked ? "release" : "main",
      headCommit: repo === linked ? tipB : tipA,
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    h.vcs_branches = () => [];
    h.vcs_log = ({ repo }) => {
      if (repo === primary) {
        return [
          {
            id: tipA,
            shortId: tipA.slice(0, 8),
            parents: [],
            refs: ["main"],
            author: "Alice",
            email: "alice@example.com",
            timeMs: 1_700_000_002_000,
            summary: "feat: package changed classes",
            message: "feat: package changed classes",
          },
        ];
      }
      return [
        {
          id: tipB,
          shortId: tipB.slice(0, 8),
          parents: [],
          refs: ["release"],
          author: "Bob",
          email: "bob@example.com",
          timeMs: 1_700_000_001_000,
          summary: "fix: include xml resources",
          message: "fix: include xml resources",
        },
      ];
    };
    h.vcs_log_refs = () => ({});
    h.vcs_log_details_batch = ({ revisions }) =>
      (revisions as string[]).map(() => ({
        message: "feat: package changed classes",
        containingBranches: [],
        signature: "N",
        signer: "",
        key: "",
        fingerprint: "",
      }));
    h.vcs_commit_files = () => [];
    h.vcs_commits_changes = () => [];
    h.vcs_config_get = () => null;
    h.vcs_tags = () => [];
    h.vcs_status = () => [];
    h.plugin_run_git_command = () => "ok";

    const themeModule = "/src/workbench/theme.ts";
    const { setTheme } = await import(/* @vite-ignore */ themeModule);
    await setTheme(mode === "dark" ? "dark" : "light");

    const pluginsBackendPath = "/src/features/plugins/backend.ts";
    const pluginsStorePath = "/src/features/plugins/store.ts";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ pluginsBackendPath);
    const { usePlugins } = await import(/* @vite-ignore */ pluginsStorePath);
    // Reset the cached memory backend so `pluginsBackend()` picks up `tauriPluginsBackend` after `stubDesktop`.
    setPluginsBackend(null);
    const template = (await createMemoryPluginsBackend().list()).plugins[0]!;
    const plugin = { ...template, id: "acme.patcher", name: "PatchExport", status: "active" as const, enabled: true };
    usePlugins.setState({
      plugins: [plugin],
      ui: [
        {
          pluginId: plugin.id,
          point: "commands",
          key: "export-zip",
          decl: { id: "export-zip", title: "Export Changed Files…" },
        },
        {
          pluginId: plugin.id,
          point: "commands",
          key: "preview-zip",
          decl: { id: "preview-zip", title: "Preview Patch Contents" },
        },
        {
          pluginId: plugin.id,
          point: "menus",
          key: "git.log.context/export-zip",
          decl: { menu: "git.log.context", command: "export-zip", submenu: "PatchExport" },
        },
        {
          pluginId: plugin.id,
          point: "menus",
          key: "git.log.context/preview-zip",
          decl: { menu: "git.log.context", command: "preview-zip", submenu: "PatchExport" },
        },
      ],
    });

    const vcsModule = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
    useVcs.setState({ available: true, root: primary, repo: primary });
    await refreshNow();
    const contextModule = "/src/platform/context.ts";
    const { setContext } = await import(/* @vite-ignore */ contextModule);
    setContext("vcsAvailable", true);
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("vcs.showLog");
  }, theme);
}

test("shows git.log.context submenu on commits and dispatches multi-commit selection across repos", async ({
  workbench: page,
}) => {
  await openGitLogWithPlugin(page, "light");
  const firstRow = page.getByRole("option", { name: /feat: package changed classes/ });
  const secondRow = page.getByRole("option", { name: /fix: include xml resources/ });
  await expect(firstRow).toBeVisible();
  await expect(secondRow).toBeVisible();
  await firstRow.getByText("feat: package changed classes").click();
  await expect(firstRow).toHaveAttribute("aria-selected", "true");
  await secondRow.getByText("fix: include xml resources").click({ modifiers: ["Meta"] });
  await expect(secondRow).toHaveAttribute("aria-selected", "true");
  await firstRow.getByText("feat: package changed classes").click({ button: "right" });

  const menu = page.getByRole("menu", { name: "Context menu" });
  const submenu = menu.getByRole("menuitem", { name: "PatchExport", exact: true });
  await expect(submenu).toBeVisible();
  await submenu.hover();
  const exportItem = page.getByRole("menuitem", { name: "Export Changed Files…", exact: true });
  await expect(exportItem).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Preview Patch Contents", exact: true })).toBeVisible();
  if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/after-git-log-context-light.png` });

  await exportItem.click();
  await expect
    .poll(() => ipcCalls(page, "plugin_run_git_command"))
    .toMatchObject([
      {
        pluginId: "acme.patcher",
        commandId: "export-zip",
        context: {
          repositories: ["/dev/acme-api", "/dev/acme-web"],
          branch: null,
          commits: [
            { repository: "/dev/acme-api", hash: "a".repeat(40), subject: "feat: package changed classes" },
            { repository: "/dev/acme-web", hash: "b".repeat(40), subject: "fix: include xml resources" },
          ],
        },
      },
    ]);
});

test("renders git.log.context submenu cleanly in dark theme", async ({ workbench: page }) => {
  await openGitLogWithPlugin(page, "dark");
  const firstRow = page.getByRole("option", { name: /feat: package changed classes/ });
  await firstRow.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  const submenu = menu.getByRole("menuitem", { name: "PatchExport", exact: true });
  await expect(submenu).toBeVisible();
  await submenu.hover();
  await expect(page.getByRole("menuitem", { name: "Export Changed Files…", exact: true })).toBeVisible();
  if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/after-git-log-context-dark.png` });
});
