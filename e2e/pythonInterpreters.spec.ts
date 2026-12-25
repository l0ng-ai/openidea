import { expect, ipcCalls, stubDesktop, stubSettingsWrites, test } from "./fixtures";
import type { Page } from "@playwright/test";

/** Settings › Languages & Frameworks › Python › All Interpreters over a stubbed backend. */
async function interpretersPage(page: Page) {
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const project = useProject.getState().project!;
    const current = useProject.getState().settings ?? {};
    const settings = {
      ...current,
      languages: {
        ...(current.languages ?? {}),
        python: {
          interpreter: "/project/.venv/bin/python",
          activateVirtualenv: true,
          interpreters: ["/envs/tools/bin/python"],
          hiddenInterpreters: ["/usr/bin/python3.9"],
          hideOtherProjectInterpreters: false,
          showInterpreterPaths: true,
        },
      },
    };
    useProject.setState({ settings });
    const sdk = (path: string, name: string, home: string | null, source: string) => ({
      path,
      name,
      version: "3.12.0",
      source,
      home,
      extra: null,
    });
    window.__ipc.handlers.settings_get = () => settings;
    window.__ipc.handlers.settings_get_global = () => settings;
    window.__ipc.handlers.project_current = () => ({ ...project, settings });
    window.__ipc.handlers.sdk_detect = () => [
      sdk("/usr/bin/python3", "Python 3.12", "/usr", "system"),
      sdk("/usr/bin/python3.9", "Python 3.9", "/usr", "system"),
      sdk("/project/.venv/bin/python", "Python 3.12 (.venv)", "/project/.venv", "venv"),
    ];
    window.__ipc.handlers.sdk_python_project_interpreters = () => [
      {
        project: "/apps/shop",
        sdk: sdk("/apps/shop/.venv/bin/python", "Python 3.11 (shop)", "/apps/shop/.venv", "venv"),
      },
    ];
    window.__ipc.handlers.sdk_python_interpreter = () =>
      sdk("/envs/tools/bin/python", "Python 3.13 (tools)", "/envs/tools", "venv");
    const actions = "/src/platform/actions.ts";
    void (await import(/* @vite-ignore */ actions)).executeAction("file.settings", "python.interpreters");
  });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("lists interpreters with their project, filters and toggles paths", async ({ workbench: page }) => {
  await stubDesktop(page);
  const dialog = await interpretersPage(page);
  const row = (name: RegExp) => dialog.getByRole("option", { name });

  await expect(row(/Python 3\.11 \(shop\)/)).toBeVisible();
  await expect(row(/Python 3\.13 \(tools\)/)).toBeVisible();
  // Removed earlier: not listed even though detection finds it.
  await expect(row(/Python 3\.9/)).toHaveCount(0);
  await expect(dialog.getByText("Project interpreter")).toBeVisible();
  await expect(dialog.getByText("/project/.venv/bin/python")).toBeVisible();

  await dialog.getByRole("button", { name: "Hide Interpreters from Other Projects" }).click();
  await expect(row(/Python 3\.11 \(shop\)/)).toHaveCount(0);
  await expect(row(/Python 3\.12 \(\.venv\)/)).toBeVisible();

  await dialog.getByRole("button", { name: "Show Interpreter Paths" }).click();
  await expect(dialog.getByText("/project/.venv/bin/python")).toHaveCount(0);
});

test("removes an interpreter in use and drops it from the interpreter combo", async ({ workbench: page }) => {
  await stubDesktop(page);
  const dialog = await interpretersPage(page);

  await dialog.getByRole("option", { name: /Python 3\.12 \(\.venv\)/ }).click();
  await dialog.getByRole("button", { name: "Remove Interpreter" }).click();
  const confirm = page.getByRole("dialog", { name: "Remove Interpreter" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(dialog.getByRole("option", { name: /Python 3\.12 \(\.venv\)/ })).toHaveCount(0);

  // The project interpreter page offers what the list keeps: no removed path, added environments included.
  await dialog.getByRole("treeitem", { name: "Dependencies", exact: true }).click();
  await dialog.getByRole("button", { name: "Python interpreter" }).click();
  await expect(page.getByRole("option", { name: /Python 3\.13 \(tools\)/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Python 3\.9/ })).toHaveCount(0);
});

test("creates Python environments in the background with status-bar progress, cancel, and error output", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await page.setViewportSize({ width: 1280, height: 820 });
  const dialog = await interpretersPage(page);
  await dialog.getByRole("treeitem", { name: "Dependencies", exact: true }).click();

  await page.evaluate(() => {
    interface PendingVenv {
      args: Record<string, unknown>;
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
    }
    const pending: PendingVenv[] = [];
    (window as unknown as { __venvRuns?: PendingVenv[] }).__venvRuns = pending;
    window.__ipc.handlers.sdk_python_hatch_envs = () => [];
    window.__ipc.handlers.sdk_python_packages = () => [];
    window.__ipc.handlers.sdk_python_effective = () => "/project/.venv/bin/python";
    window.__ipc.handlers.sdk_python_create_venv = (args) =>
      new Promise((resolve, reject) => {
        pending.push({ args, resolve, reject });
      });
    window.__ipc.handlers.cancel_request = ({ id }) => {
      const match = pending.find((p) => p.args.request === id);
      match?.reject({ kind: "cancelled", message: "cancelled" });
    };
  });

  // 1. Start creation: Add Interpreter closes immediately and runs in Background Tasks with Cancel.
  await dialog.getByRole("button", { name: "Add Interpreter…" }).click();
  const addDialog = page.getByRole("dialog", { name: "Add Python Interpreter" });
  await expect(addDialog).toBeVisible();
  await addDialog.getByRole("button", { name: "OK" }).click();
  await expect(addDialog).toBeHidden();
  // Close Settings so the user can keep working while creation runs in the background.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();

  await page.evaluate(() => {
    const run = (window as unknown as { __venvRuns: { args: Record<string, unknown> }[] }).__venvRuns[0]!;
    window.__ipc.send(run.args.onOutput, "$ /usr/bin/python3 -m venv /project/.venv");
    window.__ipc.send(run.args.onOutput, "Installing pip...");
  });

  const status = page.getByRole("button", { name: "Background tasks: Creating environment" });
  await expect(status).toBeVisible();
  await status.click();
  const tasksPopup = page.getByRole("dialog", { name: "Background tasks", exact: true });
  await expect(tasksPopup).toBeVisible();
  await expect(tasksPopup.getByText("Installing pip...")).toBeVisible();
  const firstRequestId = await page.evaluate(
    () => (window as unknown as { __venvRuns: { args: { request: unknown } }[] }).__venvRuns[0]!.args.request,
  );
  await tasksPopup.getByRole("button", { name: "Cancel Creating environment" }).click();
  await expect(tasksPopup).toBeHidden();
  await expect(status).toBeHidden();
  expect(await ipcCalls(page, "cancel_request")).toContainEqual({ id: firstRequestId });
  await expect(page.getByText("Cannot create Python environment")).toHaveCount(0);

  // 2. Failure surfaces a notification with command output.
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    void (await import(/* @vite-ignore */ actions)).executeAction("file.settings", "python.interpreter");
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Add Interpreter…" }).click();
  await expect(addDialog).toBeVisible();
  await addDialog.getByRole("button", { name: "OK" }).click();
  await expect(addDialog).toBeHidden();
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await page.evaluate(() => {
    const run = (
      window as unknown as {
        __venvRuns: { args: Record<string, unknown>; reject: (e: unknown) => void }[];
      }
    ).__venvRuns[1]!;
    window.__ipc.send(run.args.onOutput, "$ /usr/bin/python3 -m venv /project/.venv");
    window.__ipc.send(run.args.onOutput, "Error: ensurepip is not available");
    run.reject({ kind: "io", message: "/usr/bin/python3 exited with status 1\nError: ensurepip is not available" });
  });
  await expect(page.getByText("Cannot create Python environment")).toBeVisible();
  await expect(page.getByText(/Error: ensurepip is not available/)).toBeVisible();

  // 3. Success updates the project interpreter and notifies the user.
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    void (await import(/* @vite-ignore */ actions)).executeAction("file.settings", "python.interpreter");
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Add Interpreter…" }).click();
  await expect(addDialog).toBeVisible();
  await addDialog.getByLabel("Location:").fill("/project/.venv-bg");
  await addDialog.getByRole("button", { name: "OK" }).click();
  await expect(addDialog).toBeHidden();

  await page.evaluate(() => {
    const run = (
      window as unknown as {
        __venvRuns: { args: Record<string, unknown>; resolve: (v: unknown) => void }[];
      }
    ).__venvRuns[2]!;
    run.resolve({
      path: "/project/.venv-bg/bin/python",
      name: "Python 3.12 (.venv-bg)",
      version: "3.12.0",
      source: "venv",
      home: "/project/.venv-bg",
      extra: null,
    });
  });
  await expect(page.getByText("Python environment created")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Python interpreter" })).toHaveText("Python 3.12 (.venv-bg)");
});
