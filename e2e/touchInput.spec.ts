import type { EditorView } from "@codemirror/view";
import { expect, test } from "./fixtures";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 1180, height: 820 } });

test("a touch screen gets finger-sized rows and a long press opens the context menu", async ({ workbench: page }) => {
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "tablet");
  await expect(page.locator("html")).toHaveAttribute("data-touch", "");

  const row = page.getByRole("treeitem", { name: /acme-api/ });
  expect((await row.boundingBox())?.height).toBe(36);

  const box = (await row.boundingBox())!;
  const point = { x: Math.round(box.x + 40), y: Math.round(box.y + box.height / 2) };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await page.waitForTimeout(700);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

  // One menu, still open after the finger lifts.
  await expect(page.getByRole("menu")).toHaveCount(1);
  await expect(page.getByRole("menuitem", { name: "Copy Path/Reference…" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("touch-long-press.png"), animations: "disabled" });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("shows one page at a time above a bottom bar of tool windows", async ({ page }) => {
    await page.goto("/");
    const bar = page.getByRole("navigation", { name: "Tool Windows" });
    await expect(bar.getByRole("button")).toHaveText(["Agents", "Project", "Git", "Database", "More"]);
    await expect(bar.getByRole("button", { name: "Project" })).toHaveAttribute("aria-current", "page");

    await bar.getByRole("button", { name: "Git" }).tap();
    await expect(page.getByRole("region", { name: "Commit", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Log" }).tap();
    await expect(page.getByRole("region", { name: "Git", exact: true })).toBeVisible();

    await bar.getByRole("button", { name: "Project" }).tap();
    const project = page.getByRole("region", { name: "Project", exact: true });
    await expect(project.getByRole("tree", { name: "Project" })).toBeVisible();
    await expect(project.getByRole("button", { name: "Hide" })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("phone-project.png"), animations: "disabled" });

    await bar.getByRole("button", { name: "More" }).tap();
    const editTabs = page.getByRole("button", { name: "Edit Tab Bar", exact: true });
    await expect(editTabs).toBeVisible();
    await editTabs.tap();
    const more = page.getByRole("main");
    const database = more.getByRole("button", { name: "Database", exact: true });
    await expect(database).toHaveAttribute("aria-pressed", "true");
    await database.tap();
    const editorTab = more.getByRole("button", { name: "Editor", exact: true });
    await editorTab.tap();
    await expect(editorTab).toHaveAttribute("aria-pressed", "true");
    await more.getByRole("button", { name: "Done", exact: true }).tap();
    await expect(bar.getByRole("button")).toHaveText(["Agents", "Project", "Git", "Editor", "More"]);
    await editTabs.tap();
    await editorTab.tap();
    await more.getByRole("button", { name: "Done", exact: true }).tap();
    await expect(bar.getByRole("button")).toHaveText(["Agents", "Project", "Git", "More"]);
    await expect(editorTab).toBeVisible();
  });

  test("Android Back returns from Editor to More", async ({ page }) => {
    await page.goto("/");
    const bar = page.getByRole("navigation", { name: "Tool Windows" });
    await bar.getByRole("button", { name: "More" }).tap();
    await page.getByRole("button", { name: "Editor", exact: true }).tap();
    await expect(page.locator("[data-editor-area]")).toBeVisible();
    await expect(bar.getByRole("button", { name: "More" })).toHaveAttribute("aria-current", "page");
    const back = () =>
      page.evaluate(() => window.dispatchEvent(new Event("openidea:android-back", { cancelable: true })));
    expect(await back()).toBe(false);
    await expect(page.getByRole("button", { name: "Edit Tab Bar", exact: true })).toBeVisible();
    expect(await back()).toBe(true);
  });
});

// A keyboard on a dock or a tablet's keyboard cover: the editor opens for reading, and the first
// key typed turns editing on and is typed, once.
test("a hardware keyboard types into an editor opened for reading", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicesPath);
    docBackend().files.set("/dev/acme-api/notes.txt", "one\ntwo");
    await editorService().openFile("/dev/acme-api/notes.txt");
  });
  const content = page.locator(".cm-editor .cm-content").first();
  await expect(content).toHaveText(/one/);

  const fromReading = async () => {
    await content.evaluate(async (element) => {
      const modePath = "/src/editor/core/cm/touchReadMode.ts";
      const { setTouchEditing } = await import(/* @vite-ignore */ modePath);
      setTouchEditing(false);
      const view = (element as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "one\ntwo" }, selection: { anchor: 4 } });
      view.focus();
    });
    await expect(content).toHaveAttribute("inputmode", "none");
  };
  const text = () =>
    content.evaluate((element) =>
      (element as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view.state.doc.toString(),
    );

  for (const [key, expected] of [
    ["x", "one\nxtwo"],
    ["Enter", "one\n\ntwo"],
    ["Backspace", "onetwo"],
    ["Delete", "one\nwo"],
  ] as const) {
    await fromReading();
    await page.keyboard.press(key);
    await expect.poll(text, { message: key }).toBe(expected);
    await expect(content).not.toHaveAttribute("inputmode", "none");
  }

  // A shortcut keeps it reading.
  await fromReading();
  await page.keyboard.press("Meta+c");
  await expect(content).toHaveAttribute("inputmode", "none");
  expect(await text()).toBe("one\ntwo");
});

// A tablet without a keyboard: Edit, just before Split Right, turns editing on, and Done back off.
test("a tablet turns editing on and off from the editor tab row", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicesPath);
    docBackend().files.set("/dev/acme-api/notes.txt", "one\ntwo");
    await editorService().openFile("/dev/acme-api/notes.txt");
  });
  const content = page.locator(".cm-editor .cm-content").first();
  await expect(content).toHaveAttribute("inputmode", "none");

  const edit = page.getByRole("button", { name: "Edit", exact: true });
  const split = page.getByRole("button", { name: "Split Right", exact: true });
  await expect(split).toBeVisible();
  expect((await edit.boundingBox())!.x).toBeLessThan((await split.boundingBox())!.x);

  await edit.tap();
  await expect(content).not.toHaveAttribute("inputmode", "none");
  await expect(content).toBeFocused();

  // Android resizes the WebView when the soft keyboard opens.
  await page.setViewportSize({ width: 1180, height: 430 });
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "tablet");
  await expect(content).toBeFocused();
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.getByRole("button", { name: "Done", exact: true }).tap();
  await expect(content).toHaveAttribute("inputmode", "none");
});
