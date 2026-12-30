import { expect, test } from "./fixtures";

test("Show as JSON opens a console line's JSON formatted, with folding and find", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const storePath = "/src/features/run/store.ts";
    const run = await import(storePath);
    await run.startSampleOutput(0, 1);
    const id = run.useRun.getState().activeSession;
    run.clearConsole(id);
    run.runtime(id).console.append({
      kind: "stdout",
      text: 'Server started\n12:00:01 INFO Order created: {"id":7,"customer":{"name":"Test User"},"items":["a","b"]}\n',
    });
    run.runtime(id).console.flush();
    run.useRun.setState((s: { versions: Record<string, number> }) => ({
      versions: { ...s.versions, [id]: (s.versions[id] ?? 0) + 1 },
    }));
    const actionsPath = "/src/platform/actions.ts";
    await (await import(actionsPath)).executeAction("toolwindow.run");
  });
  const log = page.getByRole("log");
  const showAsJson = page.getByRole("menuitem", { name: "Show as JSON" });

  await log.getByText("Server started").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy All" })).toBeVisible();
  await expect(showAsJson).toHaveCount(0);
  await page.keyboard.press("Escape");

  await log.getByText("Order created").click({ button: "right" });
  await showAsJson.click();
  const tab = page.getByRole("tab", { name: "12:00:01 INFO Order created" });
  await expect(tab).toHaveAttribute("aria-selected", "true");
  const editor = page.getByRole("tabpanel").locator(".cm-content");
  await expect(editor.locator(".cm-line")).toHaveText([
    "{",
    '  "id": 7,',
    '  "customer": {',
    '    "name": "Test User"',
    "  },",
    '  "items": [',
    '    "a",',
    '    "b"',
    "  ]",
    "}",
  ]);
  await expect(editor).toBeFocused();

  await page.keyboard.press("Meta+f");
  const search = page.getByRole("tabpanel").getByRole("textbox").first();
  await expect(search).toBeFocused();
  await page.keyboard.type("name");
  await expect(editor.locator(".cm-openidea-findMatch")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(editor).toBeFocused();
  await page.keyboard.type("x");
  await expect(editor.locator(".cm-line").first()).toHaveText("{");

  await page.getByRole("tabpanel").locator(".cm-foldGutter button").nth(1).click();
  await expect(editor).not.toContainText("Test User");

  await log.getByText("Order created").click({ button: "right" });
  await showAsJson.click();
  await expect(tab).toHaveCount(1);
  await expect(editor).toBeFocused();
});

test("Show as JSON opens the text of a string evaluated in the Debug console", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const statePath = "/src/features/debugger/state.ts";
    const debug = await import(statePath);
    debug.adoptSession(9_000_001, { name: "Orders", status: "terminated" });
    debug.appendConsole(9_000_001, "input", "> response.text\n");
    debug.appendConsole(9_000_001, "result", `'{"id": 7, "path": "C:\\\\\\\\tmp"}'\n`);
    const actionsPath = "/src/platform/actions.ts";
    await (await import(actionsPath)).executeAction("toolwindow.debug");
  });
  const log = page.getByRole("log", { name: "Debug console" });
  await log.getByText('"id": 7').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Show as JSON" }).click();
  await expect(page.getByRole("tab", { name: "JSON", exact: true })).toHaveAttribute("aria-selected", "true");
  const editor = page.getByRole("tabpanel").locator(".cm-content");
  await expect(editor.locator(".cm-line")).toHaveText(["{", '  "id": 7,', String.raw`  "path": "C:\\tmp"`, "}"]);
  await expect(editor).toBeFocused();
});
