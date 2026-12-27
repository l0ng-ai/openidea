import { expect, stubDesktop, test } from "./fixtures";

test("the icons at the start of WHERE and ORDER BY open the history under their field", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const details = {
      columns: [{ name: "status", dataType: "text", primaryKey: false, nullable: false, default: null }],
      indexes: [],
      foreignKeys: [],
      triggers: [],
    };
    const result = {
      statement: "SELECT * FROM orders",
      columns: [{ name: "status", typeName: "TEXT" }],
      rows: [["open"]],
      affected: null,
      hasMore: false,
      elapsedMs: 1,
      executionMs: 1,
      truncated: [],
    };
    Object.assign(window.__ipc.handlers, {
      cancel_request: () => null,
      db_table_page: () => ({ result, details, offset: 0 }),
      db_table_details: () => details,
    });
    const storePath = "/src/features/database/store.ts";
    const tableInputPath = "/src/features/database/tableInput.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase } = await import(/* @vite-ignore */ storePath);
    const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "shop", name: "Shop", driver: "postgres" }],
      connected: new Set(["shop"]),
    });
    await editorService().openInput(tableInput("shop", "public", "orders"), { focus: true });
  });
  await expect(page.getByRole("gridcell", { name: "open", exact: true })).toBeVisible();

  const where = page.getByRole("textbox", { name: "WHERE filter", exact: true });
  const filterHistory = page.getByRole("button", { name: "Filter History", exact: true });
  const filterPopup = page.getByRole("listbox", { name: "Filter History", exact: true });

  // Nothing applied yet: the keyboard still opens the history, which says so.
  await filterHistory.focus();
  for (const key of ["Enter", "Space"]) {
    await page.keyboard.press(key);
    await expect(filterPopup).toHaveText("No history");
    await page.keyboard.press("Escape");
    await expect(filterPopup).toBeHidden();
    await expect(filterHistory).toBeFocused();
  }
  // It makes room for the column list when the user goes on to type.
  await filterHistory.click();
  await expect(filterPopup).toHaveText("No history");
  await where.click();
  await expect(filterPopup).toBeHidden();

  await where.fill("status = 'open'");
  await where.press("Enter");
  await filterHistory.click();
  await expect(filterPopup.getByRole("option")).toHaveText(["status = 'open'"]);
  await page.keyboard.press("Escape");

  // From the icon and from the field: the arrow keys move through the entries, Enter picks one.
  await where.fill("status = 'paid'");
  await where.press("Enter");
  for (const [opener, key] of [
    [filterHistory, "Enter"],
    [where, "ArrowDown"],
  ] as const) {
    await opener.focus();
    await page.keyboard.press(key);
    await expect(filterPopup.getByRole("option", { name: "status = 'paid'" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(filterPopup).toBeHidden();
    await expect(opener).toBeFocused();

    await page.keyboard.press(key);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowDown");
    await expect(filterPopup.getByRole("option", { name: "status = 'open'" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(where).toHaveValue("status = 'open'");
    await expect(where).toBeFocused();
    await expect(filterPopup).toBeHidden();
  }

  // Each popup starts where its field does.
  for (const [name, label] of [
    ["Filter History", "WHERE"],
    ["Order by History", "ORDER BY"],
  ] as const) {
    const field = page.locator("label", { hasText: label });
    await page.getByRole("button", { name, exact: true }).click();
    const popup = (await page.getByRole("listbox", { name, exact: true }).boundingBox())!;
    const box = (await field.boundingBox())!;
    expect([Math.round(popup.x - box.x), popup.y >= box.y + box.height]).toEqual([0, true]);
    await page.keyboard.press("Escape");
  }
});
