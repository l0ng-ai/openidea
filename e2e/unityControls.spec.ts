/**
 * The Unity Editor's controls in the main toolbar. The Editor is stubbed at the IPC layer;
 * `crates/ide-workspace/src/unity/editor` covers the connection.
 */
import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const CONNECTED = { kind: "connected", playing: false, paused: false, compiling: false, compileErrors: false };

async function openUnityProject(page: Page, unityPackage = "installed") {
  await stubDesktop(page);
  await page.evaluate(
    async ([state, unityPackage]) => {
      window.__ipc.handlers.unity_editor_state = () => state;
      window.__ipc.handlers.unity_editor_command = () => null;
      const projectModule = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectModule);
      const unity = { editorVersion: "6000.7.0f1", solutions: [], projects: [], package: unityPackage };
      useProject.setState({ project: { ...useProject.getState().project, unity } });
    },
    [CONNECTED, unityPackage] as const,
  );
}

const emit = (page: Page, state: object) =>
  page.evaluate((state) => window.__ipc.emit({ type: "unityEditor", state }), state);
const controls = (page: Page) => page.getByRole("group", { name: "Unity Editor" });

test("the controls work from the keyboard and from Find Action", async ({ workbench: page }) => {
  await expect(controls(page)).toHaveCount(0);
  await openUnityProject(page);
  const play = controls(page).getByRole("button", { name: "Play or Stop in Unity" });
  await expect(play).toBeEnabled();
  await play.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => ipcCalls(page, "unity_editor_command")).toEqual([{ command: "play" }]);
  await emit(page, { ...CONNECTED, playing: true });
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(play).toBeFocused();

  const menu = controls(page).getByRole("button", { name: "Connected to Unity Editor" });
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Refresh Unity Assets" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();

  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("navigate.findAction");
  });
  await page.getByRole("combobox", { name: "Search query" }).fill("step one frame");
  await expect(page.getByRole("option", { name: /Step One Frame in Unity/ })).toBeVisible();
});

test("a disabled control says why, and a narrow window keeps them all in view", async ({ workbench: page }) => {
  await openUnityProject(page);
  await emit(page, { kind: "notConnected" });
  const play = controls(page).getByRole("button", { name: "Play or Stop in Unity" });
  await expect(play).toBeDisabled();
  // As a button with `disabled`, it doesn't react to the pointer.
  const look = () =>
    play.evaluate((e) => {
      const { opacity, color, backgroundColor, cursor } = getComputedStyle(e);
      return { opacity, color, backgroundColor, cursor };
    });
  const idle = await look();
  expect(idle).toMatchObject({ opacity: "0.4", cursor: "default" });
  const box = (await play.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.getByRole("tooltip")).toContainText("Install version 1.1.0 or later");
  expect(await look()).toEqual(idle);
  await play.focus();
  await expect(play).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("contentinfo")).toContainText("Install version 1.1.0 or later");
  expect(await ipcCalls(page, "unity_editor_command")).toEqual([]);

  await page.setViewportSize({ width: 800, height: 600 });
  const header = page.locator("header").first();
  await expect.poll(() => header.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
  for (const button of await controls(page).getByRole("button").all())
    await expect(button).toBeInViewport({ ratio: 1 });
});

test("the Unity pane offers the package from the keyboard, also when narrow", async ({ workbench: page }) => {
  await openUnityProject(page, "missing");
  await page.evaluate(() => (window.__ipc.handlers.unity_add_package = () => "missing"));
  const notice = page.getByRole("status").filter({ hasText: "does not have the OpenIDEA package" });
  const add = notice.getByRole("button", { name: "Add Package" });
  await add.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => ipcCalls(page, "unity_add_package")).toHaveLength(1);
  await expect(page.getByText("Switch to Unity to install it.")).toBeVisible();
  await expect(page.getByRole("tree", { name: "Project" })).toBeFocused();

  await page.setViewportSize({ width: 800, height: 600 });
  for (const button of await notice.getByRole("button").all()) await expect(button).toBeInViewport({ ratio: 1 });
  expect(await notice.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);

  await notice.getByRole("button", { name: "Don't Show Again" }).click();
  await expect(notice).toHaveCount(0);
  await controls(page).getByRole("button", { name: "Connected to Unity Editor" }).click();
  await expect(page.getByRole("menuitem", { name: "Add or Update OpenIDEA Package" })).toBeVisible();
});
