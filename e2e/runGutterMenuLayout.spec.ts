import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const prefix = "reconcile-regional-inventory-and-rebuild-order-settlement-cache-for-warehouse-";
const east = prefix + "east-stage";
const west = prefix + "west-stage";
const content = JSON.stringify(
  { name: "warehouse-tools", scripts: { [east]: "node east.js", [west]: "node west.js", build: "node build.js" } },
  null,
  2,
);

test("the npm gutter keeps distinct ends of long names and runs the selected script", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 440, height: 520 });
  await stubDesktop(page);
  await page.evaluate(async (text) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicePath);
    const path = "/dev/acme-api/package.json";
    docBackend().files.set(path, text);
    const handlers = window.__ipc.handlers;
    handlers.fs_probe = () => ({ size: text.length, binary: false, tooLarge: false });
    handlers.fs_read_text = ({ path }) => docBackend().files.get(String(path)) ?? "";
    handlers.fs_read_dir = () => [];
    handlers.run_configs = () => [];
    handlers.run_start = ({ config }) => ({
      id: 7,
      configId: (config as { id: string }).id,
      name: (config as { name: string }).name,
      pid: 4242,
      running: true,
      pty: false,
    });
    await editorService().openFile(path);
  }, content);
  const editor = page.locator(".cm-editor");
  const menu = page.getByRole("menu", { name: "Context menu" });
  for (const name of [east, west]) {
    await editor.getByTitle("Run '" + name + "'", { exact: true }).click();
    const label = "Run 'npm run " + name + "'";
    const run = menu.getByRole("menuitem", { name: label, exact: true });
    const end = run.getByText(label.slice(-12), { exact: true });
    await expect(end).toBeVisible();
    await expect(end.locator("..")).toHaveAttribute("title", label);
    expect(await end.evaluate((node) => node.clientWidth >= node.scrollWidth)).toBe(true);
    const start = end.locator("..").locator(":scope > span").first();
    expect(await start.evaluate((node) => node.clientWidth < node.scrollWidth)).toBe(true);
    await expect(start).toHaveCSS("text-overflow", "ellipsis");
    const titleUnderPointer = await start.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return document.elementFromPoint(x + width / 2, y + height / 2)?.getAttribute("title");
    });
    expect(titleUnderPointer).toBe(label);
    await expect(run).toBeFocused();
    if (name === east) await run.press("Escape");
    else await run.press("Enter");
    await expect(menu).toBeHidden();
  }
  await expect
    .poll(async () => ipcCalls(page, "run_start"))
    .toMatchObject([{ config: { args: ["run", west], kind: "npm" } }]);
});

test("a Makefile gutter target runs the chosen .mk file in its own directory", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicePath);
    const path = "/dev/acme-api/tools/tasks.mk";
    const text = ".PHONY: build test\n\nbuild:\n\t@echo compiled\n\ntest:: build\n\t@echo tested\n";
    docBackend().files.set(path, text);
    const h = window.__ipc.handlers;
    h.fs_probe = () => ({ size: text.length, binary: false, tooLarge: false });
    h.fs_read_text = () => text;
    h.run_configs = () => [];
    h.run_start = ({ config, onOutput }) => {
      setTimeout(() => {
        window.__ipc.send(onOutput, { kind: "stdout", text: "compiled\ntested\n" });
        window.__ipc.emit({ type: "runExited", run: 7, code: 0 });
      }, 50);
      return {
        id: 7,
        configId: (config as { id: string }).id,
        name: "make test",
        pid: 4242,
        running: true,
        pty: false,
      };
    };
    await editorService().openFile(path);
  });
  const editor = page.locator(".cm-editor");
  await expect(editor.getByTitle("Run 'build'", { exact: true })).toBeVisible();
  await editor.getByTitle("Run 'test'", { exact: true }).click();
  await page.getByRole("menuitem", { name: "Run 'make test'" }).press("Enter");
  await expect
    .poll(() => ipcCalls(page, "run_start"))
    .toMatchObject([{ config: { kind: "make", command: "make", args: ["-f", "tasks.mk", "test"], cwd: "tools" } }]);
  await expect(
    page.getByRole("region", { name: "Run", exact: true }).getByText("tested", { exact: true }),
  ).toBeVisible();
});

test("the Terraform gutter plans the file's folder in a terminal", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicePath);
    const path = "/dev/acme-api/envs/prod/main.tf";
    const text = '# Production\nprovider "aws" {\n  region = "eu-west-1"\n}\n\nresource "aws_s3_bucket" "logs" {}\n';
    docBackend().files.set(path, text);
    const h = window.__ipc.handlers;
    h.fs_probe = () => ({ size: text.length, binary: false, tooLarge: false });
    h.fs_read_text = () => text;
    h.fs_read_dir = () => [{ name: "main.tf", path, kind: "file" }];
    h.run_configs = () => [];
    h.run_start = ({ config }) => ({
      id: 7,
      configId: (config as { id: string }).id,
      name: (config as { name: string }).name,
      pid: 4242,
      running: true,
      pty: true,
    });
    await editorService().openFile(path);
  });
  const icon = page.locator(".cm-editor").getByTitle("Run Terraform", { exact: true });
  await expect(icon).toHaveCount(1);
  await icon.click();
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByText("Not initialized yet: 'terraform init' may be needed")).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveCount(5);
  await menu.getByRole("menuitem", { name: "Run 'envs/prod: terraform plan'" }).click();
  await expect
    .poll(() => ipcCalls(page, "run_start"))
    .toMatchObject([
      { config: { kind: "shell", command: "terraform", args: ["plan"], cwd: "envs/prod", emulateTerminal: true } },
    ]);
});
