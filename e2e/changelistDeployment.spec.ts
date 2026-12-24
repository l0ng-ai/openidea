import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("the header of a changelist uploads all its files that are still on disk", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const branch = { head: "main", headCommit: "c1", upstream: null, ahead: 0, behind: 0, operation: null };
    const h = window.__ipc.handlers;
    h.vcs_roots = () => [{ root, ...branch }];
    h.vcs_branch_info = () => branch;
    h.vcs_status = () =>
      (
        [
          ["build.gradle.kts", "modified"],
          ["old.txt", "deleted"],
          ["src/Main.java", "modified"],
        ] as const
      ).map(([relPath, unstaged]) => ({
        path: `${root}/${relPath}`,
        relPath,
        staged: null,
        unstaged,
        renamedFrom: null,
      }));
    h.deploy_coverage = ({ paths }) => [{ server: "staging", paths, skipped: [] }];
    h.deploy_upload = () => new Promise(() => undefined);
    const load = (path: string) => import(/* @vite-ignore */ path);
    const { DEFAULT_DEPLOYMENT_SERVER } = await load("/src/platform/remoteSettings.ts");
    const { useProject } = await load("/src/platform/project.ts");
    const { useVcs, refreshNow } = await load("/src/features/vcs/store.ts");
    const staging = { ...DEFAULT_DEPLOYMENT_SERVER, id: "staging", name: "Staging", kind: "local", rootPath: "/srv" };
    useProject.setState({
      settings: {
        ...useProject.getState().settings,
        deployment: { servers: [staging], defaultServer: "staging" },
      },
    });
    useVcs.setState({ available: true, root, repo: root });
    await refreshNow();
  });
  await page.keyboard.press("Meta+k");
  const changes = page.getByRole("tree", { name: "Changes", exact: true });
  await changes.getByText("Changes", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Deployment" }).click();
  await page.getByRole("menuitem", { name: /^Upload to Staging/ }).click();

  await expect.poll(async () => JSON.stringify(await ipcCalls(page, "deploy_upload"))).toContain("Main.java");
  const sent = JSON.stringify(await ipcCalls(page, "deploy_upload"));
  expect(sent).toContain("/dev/acme-api/build.gradle.kts");
  expect(sent).not.toContain("old.txt");
});
