/** The Evaluate dialog beside a usable workbench, also in WebKit, whose own Tab passes over buttons. */
import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/build.gradle.kts";
const SESSION = 3;

test("Evaluate stays open beside the editor, which keeps the focus and the keys pressed in it", async ({
  workbench: page,
}) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(
    async ({ file, id }) => {
      const h = window.__ipc.handlers;
      h.debug_capabilities = () => ({});
      h.debug_completions = () => [];
      h.debug_threads = () => [{ id: 1, name: "main" }];
      h.debug_scopes = () => [{ name: "Locals", variablesReference: 100, expensive: false }];
      h.debug_variables = () => [
        { name: "qty", value: "2", typeName: "int", variablesReference: 0, evaluateName: "qty" },
      ];
      h.debug_evaluate_in = (args) => ({
        name: "r",
        typeName: "int",
        value: String(args.frameId),
        variablesReference: 0,
        evaluateName: null,
      });
      let frame = 10;
      const stop = () => {
        frame++;
        h.debug_stack_trace = () => [
          { id: frame, name: "create", path: file, line: 2, column: 0, presentationHint: null },
        ];
        handleDebugEvent(id, {
          kind: "stopped",
          threadId: 1,
          reason: "step",
          description: null,
          allThreadsStopped: true,
        });
      };
      h.debug_step = () => {
        setTimeout(stop, 20);
        return null;
      };
      const statePath = "/src/features/debugger/state.ts";
      const { adoptSession, handleDebugEvent } = await import(/* @vite-ignore */ statePath);
      adoptSession(id, { name: "Checkout", adapter: "debugpy" });
      stop();
    },
    { file: FILE, id: SESSION },
  );
  const debug = page.getByRole("region", { name: "Debug", exact: true });
  await debug.getByRole("tab", { name: "Threads & Variables" }).click();
  const qty = debug.getByRole("tree", { name: "Variables" }).getByRole("treeitem", { name: /^qty/ });
  await expect(qty).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "Evaluate expression" });
  const field = dialog.getByRole("textbox", { name: "Expression" });

  // From the Variables view's menu, whose closing gives the focus back to the view.
  await qty.click();
  await qty.click({ button: "right" });
  await page.getByRole("menuitem", { name: /Evaluate Expression/ }).click();
  await expect(field).toBeFocused();
  await expect(field).toHaveText("qty");
  // Straight back to the view it came from.
  await field.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(debug.getByRole("tree", { name: "Variables" })).toBeFocused();
  await page.keyboard.press("Alt+F8");
  await expect(field).toBeFocused();
  await expect(field).toHaveText("qty");
  await field.press("Enter");
  const result = dialog.getByRole("tree", { name: "Evaluation result" });
  await expect(result).toContainText("11");

  // Typing in the editor, Escape, Enter and Tab there don't reach the dialog.
  await dialog.getByText("Evaluate", { exact: true }).first().hover();
  await page.mouse.down();
  await page.mouse.move(1000, 640);
  await page.mouse.up();
  await editor.locator(".cm-line").first().click();
  const text = editor.locator(".cm-content");
  await expect(text).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.type("zz");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(editor.locator(".cm-line").first()).toHaveText(/^zz\s*$/);
  await expect(dialog).toBeVisible();
  await expect(field).toHaveText("qty");
  expect(await ipcCalls(page, "debug_evaluate_in")).toHaveLength(1);

  // A step with the focus in the editor: Evaluate uses the new stop's frame.
  await page.keyboard.press("F8");
  await expect.poll(() => ipcCalls(page, "debug_step")).toHaveLength(1);
  await expect(dialog.getByRole("button", { name: "Evaluate", exact: true })).toBeEnabled();
  await field.click();
  await field.press("Enter");
  await expect(result).toContainText("12");

  // In one line Tab moves the focus; in more it indents, and Escape then Tab moves the focus. That
  // Escape counts for two seconds, which a slow run can take between two keys: the clock stands still.
  await page.clock.setFixedTime(Date.now());
  const next = dialog.getByRole("button", { name: "History", exact: true });
  await field.fill("a");
  await field.press("Tab");
  await expect(next).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(field).toBeFocused();
  await field.press("End");
  await field.press("Shift+Enter");
  await page.keyboard.type("b");
  await field.press("Home");
  await field.press("Tab");
  const second = field.locator(".cm-line").nth(1);
  await expect(second).toHaveText(/^ {4}b$/);
  await expect(field).toBeFocused();
  await field.press("Shift+Tab");
  await expect(second).toHaveText(/^b$/);
  await field.press("Escape");
  await expect(dialog).toBeVisible();
  await field.press("Tab");
  await expect(next).toBeFocused();

  // Another file opens beside it; Escape twice in the field closes it and goes back to the editor.
  const other = await openFromTree(page, "App.tsx");
  // An opened file takes the focus once it is ready, which can be after its text shows.
  await expect(other.locator(".cm-content")).toBeFocused();
  await other.locator(".cm-line").first().click();
  await expect(dialog).toBeVisible();
  await field.click();
  await field.press("Home");
  await field.press("Escape");
  await field.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(text).toBeFocused();

  // The Debug window it was opened from is hidden meanwhile: the editor takes the keys.
  await debug.getByRole("tab", { name: "Threads & Variables" }).click();
  await qty.click();
  await page.keyboard.press("Alt+F8");
  await expect(field).toBeFocused();
  const toolWindows = page.getByRole("toolbar", { name: "Tool windows", exact: true });
  // Without the focus, which Chromium gives a clicked button and WebKit doesn't.
  await toolWindows.getByRole("button", { name: "Debug", exact: true }).dispatchEvent("click");
  await expect(debug).toBeHidden();
  await expect(field).toBeFocused();
  await field.press("Escape");
  await expect(dialog).toBeHidden();
  const focused = page.locator("[data-editor-area] .cm-content:focus");
  await expect(focused).toBeVisible();
  await page.keyboard.type("q");
  await expect(focused).toContainText("q");
});
