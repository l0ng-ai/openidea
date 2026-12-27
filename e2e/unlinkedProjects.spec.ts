/** Banners above build files project detection did not reach; no real builds or files are touched. */
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const files: Record<string, string> = {
  [`${ROOT}/src/main/resources/webapp/package.json`]: '{\n  "scripts": {\n    "start": "ng serve"\n  }\n}\n',
  [`${ROOT}/tools/a/b/c/pyproject.toml`]: '[project]\nname = "tool"\n',
  [`${ROOT}/tools/a/b/c/build.gradle.kts`]: "plugins {\n    java\n}\n",
};

test("offers to load an npm, a Python and a Gradle project outside the detected projects", async ({
  workbench: page,
}, info) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ files, root }) => {
      const load = (path: string) => import(/* @vite-ignore */ path);
      const h = window.__ipc.handlers;
      const model = { maven: null, gradle: [] };
      h.build_model = () => model;
      h.gradle_link_projects = () => model;
      h.run_configs = () => [];
      h.fs_entry_kind = ({ path }) => {
        if (path === `${root}/tools/a/b/settings.gradle.kts`) return "file";
        throw { kind: "notFound", message: "No such file or directory (os error 2)" };
      };
      h.run_linkable_configs = () => ["some:config"];
      h.settings_get = () => ({});
      h.settings_set = () => ({});
      const { useBuild } = await load("/src/features/build-tools/store.ts");
      useBuild.setState({ root, model, loading: false });
      const { useRun } = await load("/src/features/run/store.ts");
      useRun.setState({ loaded: true, configs: [] });
      const { docBackend } = await load("/src/editor/core/backend.ts");
      for (const [path, text] of Object.entries(files)) docBackend().files.set(path, text);
    },
    { files, root: ROOT },
  );
  const open = (path: string) =>
    page.evaluate(async (path) => {
      const { editorService } = await import(/* @vite-ignore */ "/src/workbench/contributions.ts" as string);
      await editorService().openFile(path);
    }, path);

  for (const [path, text, action] of [
    [`${ROOT}/src/main/resources/webapp/package.json`, "This project is not loaded", "Load Project"],
    [`${ROOT}/tools/a/b/c/pyproject.toml`, "This project is not loaded", "Load Project"],
    [`${ROOT}/tools/a/b/c/build.gradle.kts`, "This Gradle project is not loaded", "Load Gradle Project"],
  ] as const) {
    await open(path);
    const banner = page.getByRole("status").filter({ hasText: text });
    await expect(banner).toBeVisible();
    await expect(banner.getByRole("button", { name: "Skip" })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`${action}.png`), animations: "disabled" });
    await banner.getByRole("button", { name: action }).click();
  }
  await expect
    .poll(() => ipcCalls(page, "settings_set"))
    .toContainEqual({
      scope: "project",
      key: "projectStructure.linkedProjects",
      value: '["src/main/resources/webapp"]',
    });
  await expect
    .poll(() => ipcCalls(page, "gradle_link_projects"))
    .toEqual([{ paths: [`${ROOT}/tools/a/b/settings.gradle.kts`] }]);
});
