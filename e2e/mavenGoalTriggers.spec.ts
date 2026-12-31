import type { MavenModel } from "../src/platform/ipc";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const maven: MavenModel = {
  projects: [
    {
      pom: "pom.xml",
      dir: "",
      groupId: "dev.acme",
      artifactId: "billing",
      version: "1.0.0",
      packaging: "jar",
      displayName: "billing",
      parent: null,
      modules: [],
      aggregated: false,
      plugins: [],
      dependencies: [],
      profiles: [],
      javaVersion: 21,
      sourceEncoding: null,
      command: "mvn",
      options: [],
      env: {},
    },
  ],
  profiles: [],
  syncedAt: 1,
  stale: false,
  syncError: null,
};

test("a Maven goal set to Execute Before Build runs first, and its failure or Stop Build ends the build", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async (maven) => {
    const h = window.__ipc.handlers;
    h.build_model = () => ({ maven, gradle: [] });
    h.build_run = () => ({
      system: "maven",
      title: "billing",
      success: true,
      errors: 0,
      warnings: 0,
      durationMs: 1,
      messages: [],
      outputDirs: [],
    });
    h.cancel_request = () => null;
    let run = 0;
    h.run_start = ({ config }) => {
      const { id, name } = config as { id: string; name: string };
      return { id: ++run, configId: id, name, pid: 4242, running: true, pty: false };
    };
    h.run_stop = ({ id }) => {
      window.__ipc.emit({ type: "runExited", run: Number(id), code: 143 });
      return null;
    };
    const buildTools = "/src/features/build-tools/store.ts";
    const { loadModel, setExpanded } = await import(/* @vite-ignore */ buildTools);
    await loadModel();
    setExpanded("maven", new Set(["mvn:pom.xml", "mvn:pom.xml:lifecycle"]));
    const dock = "/src/workbench/toolwindows/store.ts";
    const { showToolWindow } = await import(/* @vite-ignore */ dock);
    showToolWindow("maven", true);
  }, maven);

  const tree = page.getByRole("tree", { name: "Maven projects" });
  await tree.getByRole("treeitem", { name: "validate", exact: true }).click({ button: "right" });
  await page.getByRole("menuitemcheckbox", { name: "Execute Before Build", exact: true }).click();
  await expect(tree.getByRole("treeitem", { name: "validate Before Build", exact: true })).toBeVisible();

  const exit = (run: number, code: number) =>
    page.evaluate(([run, code]) => window.__ipc.emit({ type: "runExited", run: run!, code: code! }), [run, code]);
  const goals = async () =>
    (await ipcCalls(page, "run_start")).map((c) => (c as { config: { args: string[] } }).config.args);
  const build = () => page.keyboard.press("Meta+F9");

  await build();
  await expect.poll(goals).toEqual([["validate"]]);
  expect(await ipcCalls(page, "build_run")).toHaveLength(0);
  await expect(page.getByRole("region", { name: "Run", exact: true })).toBeHidden();
  await exit(1, 0);
  await expect(page.getByText(/Build completed successfully/).first()).toBeVisible();
  expect(await ipcCalls(page, "build_run")).toHaveLength(1);

  await build();
  await expect.poll(goals).toHaveLength(2);
  await exit(2, 1);
  const buildWindow = page.getByRole("region", { name: "Build", exact: true });
  await expect(buildWindow.getByText(/'billing \[validate\]' failed with exit code 1/).first()).toBeVisible();
  expect(await ipcCalls(page, "build_run")).toHaveLength(1);

  await build();
  await expect.poll(goals).toHaveLength(3);
  await buildWindow.getByRole("button", { name: /^Stop/ }).click();
  await expect.poll(async () => (await ipcCalls(page, "run_stop")).length).toBe(1);
  await expect(buildWindow.getByText(/cancelled/i).first()).toBeVisible();
  expect(await ipcCalls(page, "build_run")).toHaveLength(1);
});
