import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const VALUES = "replicaCount: 2\nimage:\n  repository: nginx\n  tag: 1.27\n";

/** A Helm chart archive in the project; the in-memory file system lists its entries the way `ide-vfs` does. */
async function seedChart(page: Page) {
  await page.evaluate(async (values) => {
    const fsModule = "/src/features/project-tree/fs.ts";
    const storeModule = "/src/features/project-tree/store.ts";
    const backendModule = "/src/editor/core/backend.ts";
    const { projectFs } = await import(/* @vite-ignore */ fsModule);
    const { useProjectTree, loadDir } = await import(/* @vite-ignore */ storeModule);
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const root: string = useProjectTree.getState().root;
    const chart = `${root}/charts/web-app-1.4.2.tgz`;
    const fs = projectFs(root);
    await fs.createFile(chart);
    const entry = (path: string, kind: "file" | "dir") => ({
      name: path.slice(path.lastIndexOf("/") + 1),
      path,
      kind,
      size: 0,
      mtimeMs: 0,
      ignored: false,
      excluded: false,
      hidden: false,
    });
    const entries: Record<string, ReturnType<typeof entry>[]> = {
      [`${chart}!`]: [entry(`${chart}!/web-app`, "dir")],
      [`${chart}!/web-app`]: [
        entry(`${chart}!/web-app/templates`, "dir"),
        entry(`${chart}!/web-app/Chart.yaml`, "file"),
        entry(`${chart}!/web-app/values.yaml`, "file"),
      ],
      [`${chart}!/web-app/templates`]: [entry(`${chart}!/web-app/templates/deployment.yaml`, "file")],
    };
    const readDir = fs.readDir.bind(fs);
    fs.readDir = async (path: string) => entries[path] ?? readDir(path);
    docBackend().files.set(`${chart}!/web-app/values.yaml`, values);
    await loadDir(root, true);
    await loadDir(`${root}/charts`, true);
  }, VALUES);
}

test("an archive in the project expands like a folder and opens its files in the editor", async ({
  workbench: page,
}) => {
  await seedChart(page);
  const tree = page.getByRole("tree", { name: "Project" });
  await tree.getByRole("treeitem", { name: "charts", exact: true }).dblclick();
  const chart = tree.getByRole("treeitem", { name: "web-app-1.4.2.tgz", exact: true });
  await expect(chart).toHaveAttribute("aria-expanded", "false");

  await chart.dblclick();
  await expect(chart).toHaveAttribute("aria-expanded", "true");
  await tree.getByRole("treeitem", { name: "web-app", exact: true }).dblclick();
  // Entries carry the read-only lock, like library files.
  const values = tree.getByRole("treeitem", { name: "Read-only values.yaml", exact: true });
  await expect(tree.getByRole("treeitem", { name: "templates", exact: true })).toBeVisible();
  await values.dblclick();

  const editor = page.locator(".cm-content").filter({ hasText: "replicaCount" });
  await expect(editor).toBeVisible();
  await expect(page.getByRole("tab", { name: /values\.yaml/ })).toBeVisible();

  // Entries are read-only: their menu has no Delete or Rename.
  await values.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /^Copy Path/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^Delete/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await chart.dblclick();
  await expect(values).toHaveCount(0);
});
