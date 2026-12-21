/**
 * Install dependencies from the context menus of a package manifest (Project view, editor, editor
 * tab). The host is
 * stubbed at the IPC layer: the spec checks the menu and the exact command it starts, and where.
 */
import type { Page } from "@playwright/test";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

const SHOTS = process.env.E2E_SHOTS;
const ROOT = "/dev/acme-api";
const PYTHON = `${ROOT}/.venv/bin/python`;

async function seed(page: Page, paths: string[]) {
  await page.evaluate(async (paths) => {
    const projectModule = "/src/platform/project.ts";
    const filesModule = "/src/features/project-tree/fs.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const { projectFs } = await import(/* @vite-ignore */ filesModule);
    const root = useProject.getState().project.root;
    for (const path of paths) {
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
      if (dir) await projectFs(root).createDir(`${root}/${dir}`);
      await projectFs(root).createFileBytes(`${root}/${path}`, new TextEncoder().encode("{}\n"));
    }
  }, paths);
}

async function openMenu(page: Page, name: string) {
  await page.getByRole("treeitem", { name, exact: true }).click({ button: "right" });
}

interface Host {
  /** Names in every folder the install reads. */
  files: string[];
  /** Paths that exist (for `fs_entry_kind`). */
  existing?: string[];
  /** What `run_apply_settings` fails with, when it does. */
  failure?: string;
}

/** Stubs the host and records every started configuration as `command args… @ cwd`. */
async function stubHost(page: Page, host: Host) {
  await stubDesktop(page);
  await page.evaluate(
    ({ host, python }) => {
      const h = window.__ipc.handlers;
      const runs: string[] = [];
      (window as unknown as { __runs: string[] }).__runs = runs;
      let id = 100;
      h.fs_read_dir = () => host.files.map((name) => ({ name, kind: "file", mtimeMs: 1 }));
      h.fs_read_text = () => null;
      h.fs_entry_kind = (args) => (host.existing?.includes(String(args.path)) ? "file" : null);
      h.sdk_python_effective = () => python;
      h.sdk_php_composer_install = () => null;
      h.run_apply_settings = (args) => {
        if (host.failure) throw { kind: "untrusted", message: host.failure, detail: null };
        return args.configs;
      };
      h.run_start = (args) => {
        const c = args.config as { command: string; args: string[]; cwd: string };
        runs.push(`${[c.command, ...c.args].join(" ")} @ ${c.cwd}`);
        const run = ++id;
        setTimeout(() => window.__ipc.emit({ type: "runExited", run, code: 0 }), 20);
        return { id: run, configId: "x", name: "install", pid: 1, running: true, pty: false };
      };
    },
    { host, python: PYTHON },
  );
}

const runs = (page: Page) => page.evaluate(() => (window as unknown as { __runs: string[] }).__runs);

test("package.json installs with the package manager of its lockfile", async ({ workbench: page }) => {
  await seed(page, ["package.json"]);
  await openMenu(page, "package.json");
  const item = page.getByRole("menuitem", { name: "Install Node.js Dependencies" });
  await expect(item).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/package-json-menu.png`, animations: "disabled" });
  await stubHost(page, { files: ["package.json", "pnpm-lock.yaml"], existing: [`${ROOT}/package.json`] });
  await item.click();
  await expect.poll(() => runs(page)).toEqual([`pnpm install @ ${ROOT}`]);
});

test("a nested composer.json installs in its own folder", async ({ workbench: page }) => {
  await seed(page, ["php/composer.json"]);
  await page.getByRole("treeitem", { name: "php", exact: true }).click();
  await page.keyboard.press("ArrowRight");
  await openMenu(page, "composer.json");
  await stubHost(page, { files: ["composer.json"] });
  await page.getByRole("menuitem", { name: "Composer Install" }).click();
  await expect.poll(() => runs(page)).toEqual([`composer install @ ${ROOT}/php`]);
});

test("requirements.txt installs with pip into the project's interpreter", async ({ workbench: page }) => {
  await seed(page, ["requirements.txt"]);
  await openMenu(page, "requirements.txt");
  const item = page.getByRole("menuitem", { name: "Install Python Dependencies" });
  await expect(item).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/requirements-menu.png`, animations: "disabled" });
  await stubHost(page, { files: ["requirements.txt"], existing: [`${ROOT}/.venv/bin/pip`] });
  await item.click();
  await expect.poll(() => runs(page)).toEqual([`${PYTHON} -m pip install -r requirements.txt @ ${ROOT}`]);
});

test("pyproject.toml runs the tool of its lockfile", async ({ workbench: page }) => {
  await seed(page, ["pyproject.toml"]);
  await openMenu(page, "pyproject.toml");
  await stubHost(page, { files: ["pyproject.toml", "uv.lock"] });
  await page.getByRole("menuitem", { name: "Install Python Dependencies" }).click();
  await expect.poll(() => runs(page)).toEqual([`uv sync @ ${ROOT}`]);
});

test("an install that cannot start says why", async ({ workbench: page }) => {
  await seed(page, ["requirements.txt"]);
  await openMenu(page, "requirements.txt");
  await stubHost(page, { files: ["requirements.txt"], failure: "the project is in Restricted Mode" });
  await page.getByRole("menuitem", { name: "Install Python Dependencies" }).click();
  await expect(page.getByText("Cannot install dependencies")).toBeVisible();
  await expect(page.getByText("the project is in Restricted Mode")).toBeVisible();
  expect(await runs(page)).toEqual([]);
});

for (const [file, label] of [
  ["App.csproj", "Restore .NET Project"],
  ["go.mod", "Download Go Modules"],
  ["Podfile", "Pod Install"],
] as const)
  test(`${file} has its install item once, in the shared place`, async ({ workbench: page }) => {
    await seed(page, [file]);
    await openMenu(page, file);
    await expect(page.getByRole("menuitem", { name: label, exact: true })).toHaveCount(1);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${file}-menu.png`, animations: "disabled" });
  });

test("package.json installs from the editor's context menu", async ({ workbench: page }) => {
  await seed(page, ["package.json"]);
  const editor = await openFromTree(page, "package.json");
  await editor.locator(".cm-content").click({ button: "right" });
  const item = page.getByRole("menuitem", { name: "Install Node.js Dependencies" });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/package-json-editor-menu.png`, animations: "disabled" });
  await stubHost(page, { files: ["package.json", "pnpm-lock.yaml"], existing: [`${ROOT}/package.json`] });
  await item.click();
  await expect.poll(() => runs(page)).toEqual([`pnpm install @ ${ROOT}`]);
});

for (const [file, label] of [
  ["package.json", "Install Node.js Dependencies"],
  ["composer.json", "Composer Install"],
  ["requirements.txt", "Install Python Dependencies"],
  ["pyproject.toml", "Install Python Dependencies"],
  ["App.csproj", "Restore .NET Project"],
  ["go.mod", "Download Go Modules"],
  ["Podfile", "Pod Install"],
] as const)
  test(`${file} has its install item once in the editor and editor tab menus`, async ({ workbench: page }) => {
    await seed(page, [file]);
    const editor = await openFromTree(page, file);
    const item = page.getByRole("menuitem", { name: label, exact: true });
    await editor.locator(".cm-content").click({ button: "right" });
    await expect(item).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(item).toHaveCount(0);
    await page.getByRole("tab", { name: file, exact: true }).click({ button: "right" });
    await expect(item).toHaveCount(1);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${file}-tab-menu.png`, animations: "disabled" });
  });

test("other files have no install item", async ({ workbench: page }) => {
  await seed(page, ["tsconfig.json"]);
  await openMenu(page, "tsconfig.json");
  await expect(page.getByRole("menuitem", { name: "Jump to Source" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^(Install .* Dependencies|Composer Install)$/ })).toHaveCount(0);
});
