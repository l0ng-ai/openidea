import { expect, stubDesktop, test } from "./fixtures";

const amountName = "regionalSettlementAmountFromExternalProcessorBeforeRounding";
const routingName = "settlementRoutingReferenceForCrossBorderReconciliation";
const routingText = "APR-2026 / eu-west / batch-701 / settlement complete";
const routingValue = "'" + routingText + "'";
const invalidValueMessage = "The settlement amount must be a valid decimal expression.";

test.describe("a paused session with editable values", () => {
  test.beforeEach(async ({ workbench: page }) => {
    await page.setViewportSize({ width: 1220, height: 760 });
    await stubDesktop(page);
    await page.evaluate(
      async ({ amountName, routingName, routingValue, invalidValueMessage }) => {
        const debugModule = "/src/features/debugger/state.ts";
        const layoutModule = "/src/workbench/toolwindows/store.ts";
        const servicesModule = "/src/workbench/contributions.ts";
        const { adoptSession } = await import(/* @vite-ignore */ debugModule);
        const { moveToolWindow, setToolWindowSize } = await import(/* @vite-ignore */ layoutModule);
        const { toolWindowService } = await import(/* @vite-ignore */ servicesModule);
        const h = window.__ipc.handlers;
        let amountValue = "47.74";
        const amount = () => ({
          name: amountName,
          value: amountValue,
          typeName: "float",
          variablesReference: 0,
          evaluateName: amountName,
        });
        h.debug_scopes = () => [{ name: "Locals", variablesReference: 100, expensive: false }];
        h.debug_variables = () => [
          amount(),
          { name: routingName, value: routingValue, typeName: "str", variablesReference: 0, evaluateName: routingName },
        ];
        h.debug_set_variable = ({ value }) => {
          if (value === "invalid") throw { kind: "invalid", message: invalidValueMessage, detail: null };
          amountValue = String(value);
          return amount();
        };
        adoptSession(91, {
          name: "Checkout",
          adapter: "debugpy",
          status: "paused",
          selectedFrame: 11,
          frames: [{ id: 11, name: "checkout", path: null, line: 0, column: 0, presentationHint: null }],
        });
        moveToolWindow("debug", "right");
        setToolWindowSize("right", 390);
        toolWindowService().show("debug", true);
      },
      { amountName, routingName, routingValue, invalidValueMessage },
    );

    const debug = page.getByRole("region", { name: "Debug", exact: true });
    await debug.getByRole("tab", { name: "Threads & Variables", exact: true }).click();
  });

  test("keeps values and their full-value action readable in a narrow debugger", async ({ workbench: page }) => {
    const debug = page.getByRole("region", { name: "Debug", exact: true });
    const amount = debug.getByText("47.74", { exact: true });
    await expect
      .poll(() => amount.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1))
      .toBe(true);
    const routing = debug.getByRole("treeitem").filter({ hasText: routingName });
    const show = routing.getByTitle("Show", { exact: true });
    await expect(show).toBeInViewport({ ratio: 1 });
    await show.click();
    const dialog = page.getByRole("dialog", { name: `Value of ${routingName}` });
    await expect(dialog.getByText(routingText, { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await page.setViewportSize({ width: 1640, height: 760 });
    await page.evaluate(async () => {
      const layoutModule = "/src/workbench/toolwindows/store.ts";
      const { moveToolWindow } = await import(/* @vite-ignore */ layoutModule);
      moveToolWindow("debug", "bottom");
    });
    await expect(show).toBeHidden();
    await expect
      .poll(() =>
        routing.getByText(routingValue, { exact: true }).evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      )
      .toBe(true);
  });

  test("keeps the variable label and input in place when editing a value", async ({ workbench: page }) => {
    const debug = page.getByRole("region", { name: "Debug", exact: true });
    const row = debug.getByRole("treeitem").filter({ hasText: amountName });
    const name = row.getByText(amountName, { exact: true });
    await row.click();
    const nameBefore = (await name.boundingBox())!;
    const equal = row.getByText("=", { exact: true });
    const equalBefore = (await equal.boundingBox())!;
    const color = await name.evaluate((el) => getComputedStyle(el).color);

    await page.keyboard.press("F2");
    const input = row.getByRole("textbox", { name: `New value of ${amountName}` });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("47.74");
    await expect(name).toHaveCSS("color", color);
    expect((await name.boundingBox())!.x).toBeCloseTo(nameBefore.x, 0);
    expect((await equal.boundingBox())!.x).toBeCloseTo(equalBefore.x, 0);
    await expect(row.locator("svg")).toHaveCount(1);

    await input.fill("invalid");
    await input.press("Enter");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAttribute("title", invalidValueMessage);
    await expect(input).toBeInViewport({ ratio: 1 });
    expect((await input.boundingBox())!.width).toBeGreaterThan(60);
    expect((await equal.boundingBox())!.x).toBeCloseTo(equalBefore.x, 0);

    await input.press("Escape");
    await expect(input).toBeHidden();
    await expect(row).toContainText("47.74");

    await page.keyboard.press("F2");
    await expect(input).toHaveValue("47.74");
    await input.fill("48.25");
    await input.press("Enter");
    await expect(input).toBeHidden();
    await expect(row).toContainText("48.25");
  });
});

test("keeps a decimal value legible beside a long runtime type", async ({ workbench: page }) => {
  const name = "dailySettlementTotal";
  const type = "ExactSettlementAmountForCrossBorderReconciliation";
  const value = "12486245.8067";
  const countName = "pendingInvoices";
  await page.setViewportSize({ width: 1100, height: 720 });
  await stubDesktop(page);
  await page.evaluate(
    async ({ name, type, value, countName }) => {
      const debugModule = "/src/features/debugger/state.ts";
      const layoutModule = "/src/workbench/toolwindows/store.ts";
      const serviceModule = "/src/workbench/contributions.ts";
      const { adoptSession } = await import(/* @vite-ignore */ debugModule);
      const { moveToolWindow, setToolWindowSize } = await import(/* @vite-ignore */ layoutModule);
      const { toolWindowService } = await import(/* @vite-ignore */ serviceModule);
      window.__ipc.handlers.debug_scopes = () => [{ name: "Locals", variablesReference: 100, expensive: false }];
      window.__ipc.handlers.debug_variables = () => [
        { name, value, typeName: type, variablesReference: 0, evaluateName: name },
        { name: countName, value: "327", typeName: "int", variablesReference: 0, evaluateName: countName },
      ];
      adoptSession(92, {
        name: "Settlement",
        adapter: "debugpy",
        status: "paused",
        selectedFrame: 11,
        frames: [{ id: 11, name: "settle", path: null, line: 0, column: 0, presentationHint: null }],
      });
      moveToolWindow("debug", "right");
      setToolWindowSize("right", 280);
      toolWindowService().show("debug", true);
    },
    { name, type, value, countName },
  );
  const debug = page.getByRole("region", { name: "Debug", exact: true });
  await debug.getByRole("tab", { name: "Threads & Variables", exact: true }).click();
  const variable = debug.getByRole("treeitem").filter({ hasText: name });
  const amount = variable.getByText(value, { exact: true });
  const annotation = variable.getByTitle(`{${type}}`, { exact: true });
  await expect(amount).toBeVisible();
  await expect.poll(() => amount.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(variable.getByTitle("Show", { exact: true })).toBeHidden();
  await expect(annotation).toBeVisible();

  const shortValueName = debug.getByText(countName, { exact: true });
  await expect.poll(() => shortValueName.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 1440, height: 760 });
  await page.evaluate(async () => {
    const layoutModule = "/src/workbench/toolwindows/store.ts";
    const { moveToolWindow, setToolWindowSize } = await import(/* @vite-ignore */ layoutModule);
    moveToolWindow("debug", "bottom");
    setToolWindowSize("bottom", 310);
  });
  await expect.poll(() => annotation.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("Mark Object labels a JVM instance across Variables, Watches and editor inline values", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await stubDesktop(page);
  await page.evaluate(async () => {
    const backendModule = "/src/editor/core/backend.ts";
    const debugModule = "/src/features/debugger/state.ts";
    const layoutModule = "/src/workbench/toolwindows/store.ts";
    const serviceModule = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const { adoptSession, addWatch, selectFrame } = await import(/* @vite-ignore */ debugModule);
    const { moveToolWindow } = await import(/* @vite-ignore */ layoutModule);
    const { editorService, toolWindowService } = await import(/* @vite-ignore */ serviceModule);
    const filePath = "/dev/acme-api/OrderService.java";
    docBackend().files.set(
      filePath,
      [
        "class OrderService {",
        "  void process(Order order, int count) {",
        "    Order empty = null;",
        "    System.out.println(order);",
        "  }",
        "}",
      ].join("\n"),
    );
    const h = window.__ipc.handlers;
    h.debug_scopes = () => [{ name: "Locals", variablesReference: 200, expensive: false }];
    h.debug_variables = () => [
      { name: "order", value: "Order@1234", typeName: "Order", variablesReference: 201, evaluateName: "order" },
      { name: "count", value: "42", typeName: "int", variablesReference: 0, evaluateName: "count" },
      { name: "empty", value: "null", typeName: "Order", variablesReference: 0, evaluateName: "empty" },
    ];
    h.debug_evaluate_in = ({ expression }) => ({
      name: String(expression),
      value: "Order@1234",
      typeName: "Order",
      variablesReference: 201,
      evaluateName: String(expression),
    });
    await editorService().openFile(filePath);
    addWatch("this.activeOrder");
    adoptSession(93, {
      name: "OrderService",
      adapter: "java-debug",
      status: "paused",
      selectedFrame: 12,
      frames: [{ id: 12, name: "process", path: filePath, line: 3, column: 0, presentationHint: null }],
    });
    selectFrame(93, 12, false);
    moveToolWindow("debug", "bottom");
    toolWindowService().show("debug", true);
  });

  const debug = page.getByRole("region", { name: "Debug", exact: true });
  await debug.getByRole("tab", { name: "Threads & Variables", exact: true }).click();
  const orderRow = debug.getByRole("treeitem").filter({ hasText: "order" }).first();
  const watchRow = debug.getByRole("treeitem").filter({ hasText: "this.activeOrder" });
  const countRow = debug.getByRole("treeitem").filter({ hasText: "count" });
  const nullRow = debug.getByRole("treeitem").filter({ hasText: "empty" });
  await expect(orderRow).toContainText("{Order@1234}");
  await expect(watchRow).toContainText("{Order@1234}");

  // Primitive and null rows do not offer Mark Object….
  await countRow.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /Mark Object/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await nullRow.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /Mark Object/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Mark Order@1234 via context menu dialog.
  await orderRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: /Mark Object/ }).click();
  const dialog = page.getByRole("dialog", { name: "Mark Object" });
  const input = dialog.getByRole("textbox", { name: "Object label" });
  await expect(input).toBeFocused();
  await expect(dialog.getByRole("button", { name: "OK" })).toBeDisabled();
  await input.fill("primary");
  await input.press("Enter");
  await expect(dialog).toBeHidden();

  // Label appears in Variables, Watches, and editor inline values.
  await expect(orderRow).toContainText("[primary]");
  await expect(watchRow).toContainText("[primary]");
  await expect(page.locator(".cm-content")).toContainText("order: {Order@1234} [primary]");

  // Unmark from the Watch row removes the label everywhere.
  await watchRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: /Unmark Object/ }).click();
  await expect(orderRow).not.toContainText("[primary]");
  await expect(watchRow).not.toContainText("[primary]");
  await expect(page.locator(".cm-content")).not.toContainText("[primary]");
});
