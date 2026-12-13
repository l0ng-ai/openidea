import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

for (const [locale, title, labels] of [
  ["en", "Open Project", ["Cancel", "New Tab", "New Window", "This Window"]],
  ["fr", "Ouvrir un projet", ["Annuler", "Nouvel onglet", "Nouvelle fenêtre", "Cette fenêtre"]],
] as const) {
  test(`the remote Open Project prompt keeps its four actions on one row (${locale})`, async ({ workbench: page }) => {
    await page.evaluate(async (locale) => {
      const localeModule = "/src/platform/i18n.ts";
      await (await import(/* @vite-ignore */ localeModule)).setLocale(locale);
      const projectModule = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectModule);
      const { settings } = useProject.getState();
      useProject.setState({ settings: { ...settings, general: { ...settings?.general, openProjectIn: "ask" } } });
      const windows = "/src/workbench/projectWindow.ts";
      void (await import(/* @vite-ignore */ windows)).chooseProjectWindow("tauri", false);
    }, locale);

    const dialog = page.getByRole("dialog", { name: title, exact: true });
    const buttons = dialog.getByRole("button");
    await expect(buttons).toHaveText([...labels]);
    await expect(dialog.getByRole("button", { name: labels[3] })).toBeFocused();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: test.info().outputPath("remote-open-project.png"), animations: "disabled" });
    const rows = await buttons.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
    expect(Math.max(...rows) - Math.min(...rows)).toBeLessThanOrEqual(1);

    // Keep the existing wrapping behavior in smaller windows rather than clipping actions.
    await page.setViewportSize({ width: 420, height: 455 });
    for (const button of await buttons.all()) await expect(button).toBeInViewport({ ratio: 1 });
    const footer = dialog.locator("[data-dialog-footer]");
    expect(await footer.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
}

test("attaches a folder to the current remote workspace from the Open Project prompt", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const remoteModule = "/src/platform/remote.ts";
    const windowModule = "/src/workbench/projectWindow.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const { enableRemote } = await import(/* @vite-ignore */ remoteModule);
    const { openRemoteProject } = await import(/* @vite-ignore */ windowModule);
    const { project, settings } = useProject.getState();
    const target = { kind: "ssh", config: "devbox" };
    enableRemote({
      target,
      root: project.root,
      host: "devbox",
      os: "linux",
      commands: ["project_trust_status", "workspace_attach", "project_current", "fs_read_dir"],
    });
    window.__ipc.handlers.window_open_remote = () => ({ kind: "current" });
    window.__ipc.handlers.settings_get_global = () => settings;
    const member = "/dev/tauri";
    let members = [project.root];
    window.__ipc.handlers.remote_invoke = ({ cmd, args }) => {
      if (cmd === "fs_read_dir") return "[]";
      if (cmd === "project_trust_status") return JSON.stringify({ root: member, trusted: true, decided: true });
      if (cmd === "workspace_attach" && JSON.parse(String(args)).path === member) {
        members = [...members, member];
        return JSON.stringify(project.root);
      }
      if (cmd === "project_current") {
        return JSON.stringify({ ...project, workspace: { name: project.name, container: false, projects: members } });
      }
      throw { kind: "unavailable", message: `Unexpected remote command ${cmd}` };
    };
    void openRemoteProject(target, member);
  });

  const dialog = page.getByRole("dialog", { name: "Open Project", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "This Window" })).toBeFocused();
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(async (theme) => {
      const themeModule = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themeModule)).setTheme(theme);
      await document.fonts.ready;
    }, theme);
    await page.screenshot({ path: test.info().outputPath(`remote-attach-${theme}.png`), animations: "disabled" });
  }
  await expect(dialog.getByRole("button")).toHaveText(["Cancel", "Attach", "New Tab", "New Window", "This Window"]);

  await page.setViewportSize({ width: 420, height: 455 });
  for (const button of await dialog.getByRole("button").all()) await expect(button).toBeInViewport({ ratio: 1 });
  const attach = dialog.getByRole("button", { name: "Attach", exact: true });
  await attach.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await ipcCalls(page, "remote_invoke")).filter(({ cmd }) => cmd === "workspace_attach"))
    .toMatchObject([{ cmd: "workspace_attach", args: '{"path":"/dev/tauri"}' }]);
  await expect(page.getByRole("treeitem", { name: /tauri/ })).toBeVisible();
  expect(await ipcCalls(page, "window_open_remote")).toEqual([
    { target: { kind: "ssh", config: "devbox" }, path: "/dev/tauri", newWindow: false, inTab: false },
  ]);
});
