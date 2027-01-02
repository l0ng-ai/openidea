import { expect, test } from "./fixtures";

test("keeps breakpoint details editable when the dialog gets narrow", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 500, height: 480 });
  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const storeModule = "/src/features/debugger/breakpoints/store.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    const { addBreakpoint } = await import(/* @vite-ignore */ storeModule);
    addBreakpoint("/dev/acme-api/CheckInternationalSettlementBeforeDispatch.java", 7, {
      condition: "amount > 100",
    });
    addBreakpoint("/dev/acme-api/Receipt.java", 4);
    await executeAction("debug.viewBreakpoints");
  });

  const dialog = page.getByRole("dialog", { name: "Breakpoints" });
  const list = dialog.getByRole("listbox", { name: "All breakpoints" });
  const condition = dialog.locator('input[aria-label="Condition"]');
  await expect(condition).toHaveValue("amount > 100");
  const actions = dialog.getByRole("group", { name: "Actions", exact: true });
  await expect(actions).toBeVisible();
  await expect(dialog.getByText("Condition", { exact: true })).toHaveCSS("font-size", "13px");
  await expect(dialog.getByText("Hit count", { exact: true })).toHaveCSS("font-size", "13px");
  await expect.poll(async () => (await condition.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(240);
  await expect(dialog.getByRole("button", { name: "Done", exact: true })).toBeInViewport({ ratio: 1 });
  await condition.fill("amount > 250");
  await actions.getByRole("checkbox", { name: '"Breakpoint hit" message', exact: true }).check();
  await actions.getByRole("checkbox", { name: "Evaluate and log", exact: true }).check();
  const log = actions.getByRole("textbox", { name: "Evaluate and log", exact: true });
  await log.fill("total: {amount}");
  const temporary = actions.getByRole("checkbox", { name: "Remove once hit", exact: true });
  await temporary.check();
  const first = list.getByRole("option", { name: /CheckInternationalSettlementBeforeDispatch\.java:8/ });
  await expect(first.getByText(":8", { exact: true })).toBeInViewport({ ratio: 1 });
  await list.getByRole("option", { name: /Receipt\.java:5/ }).click();
  await expect(condition).toHaveValue("");
  await first.click();
  await expect(condition).toHaveValue("amount > 250");
  await expect(log).toHaveValue("total: {amount}");
  await expect(temporary).toBeChecked();

  await page.setViewportSize({ width: 1080, height: 760 });
  const divider = dialog.locator('[data-separator][aria-orientation="vertical"]');
  await expect(divider).toBeInViewport();
  const oldWidth = (await list.boundingBox())!.width;
  const handle = (await divider.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60, handle.y + handle.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await list.boundingBox())?.width ?? 0).toBeGreaterThan(oldWidth + 20);
  await expect(condition).toHaveValue("amount > 250");
  const request = dialog.getByRole("textbox", { name: "Part of a request URL" });
  await request.scrollIntoViewIfNeeded();
  await expect(request).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toBeHidden();
});

test("F2 edits the selected breakpoint's description and returns to the list", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const storeModule = "/src/features/debugger/breakpoints/store.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    const { addBreakpoint } = await import(/* @vite-ignore */ storeModule);
    addBreakpoint("/dev/acme-api/Order.java", 7);
    addBreakpoint("/dev/acme-api/Receipt.java", 4);
    await executeAction("debug.viewBreakpoints");
  });
  const list = page.getByRole("dialog", { name: "Breakpoints" }).getByRole("listbox", { name: "All breakpoints" });
  const receipt = list.getByRole("option", { name: /Receipt\.java:5/ });
  await receipt.click();
  await page.keyboard.press("F2");
  await expect(page.getByRole("textbox", { name: "Description:" })).toBeFocused();
  await page.keyboard.type("Total is wrong after a refund");
  await page.keyboard.press("Enter");
  await expect(receipt.getByText("Total is wrong after a refund")).toBeVisible();
  await expect(receipt.getByText(":5", { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(list).toBeFocused();

  await receipt.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit Description…" }).click();
  await expect(page.getByRole("textbox", { name: "Description:" })).toHaveValue("Total is wrong after a refund");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Breakpoints" })).toBeVisible();
});

test("moves breakpoints to a group and turns it off as a whole", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const storeModule = "/src/features/debugger/breakpoints/store.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    const { addBreakpoint } = await import(/* @vite-ignore */ storeModule);
    for (const line of [4, 9, 14]) addBreakpoint("/dev/acme-api/Receipt.java", line);
    await executeAction("debug.viewBreakpoints");
  });
  const list = page.getByRole("dialog", { name: "Breakpoints" }).getByRole("listbox", { name: "All breakpoints" });
  const row = (line: number) => list.getByRole("option", { name: new RegExp(`Receipt\\.java:${line}(?!\\d)`) });

  await row(5).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to Group" }).hover();
  await page.getByRole("menuitem", { name: "New Group…" }).click();
  await page.getByRole("textbox", { name: "Group name:" }).fill("checkout");
  await page.keyboard.press("Enter");
  await expect(list.getByRole("option").first()).toHaveText("checkout");

  await row(10).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to Group" }).hover();
  await page.getByRole("menuitem", { name: "checkout", exact: true }).click();
  const group = list.getByRole("checkbox", { name: "Enable group checkout" });
  await group.uncheck();
  await expect(row(5).getByRole("checkbox")).not.toBeChecked();
  await expect(row(10).getByRole("checkbox")).not.toBeChecked();
  await expect(row(15).getByRole("checkbox")).toBeChecked();
  // The breakpoints are indented under the group.
  const left = async (box: typeof group) => (await box.boundingBox())!.x;
  expect(await left(row(5).getByRole("checkbox"))).toBeGreaterThan(await left(group));
  expect(await left(row(15).getByRole("checkbox"))).toBe(await left(group));
});
