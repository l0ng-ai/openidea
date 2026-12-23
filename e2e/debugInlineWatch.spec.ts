import type { EditorView } from "@codemirror/view";
import { expect, stubDesktop, test } from "./fixtures";

test("a field picked in an inline value becomes an inline watch on that line", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const path = "/dev/acme-api/checkout.py";
    const h = window.__ipc.handlers;
    const value = (name: string, value: string, typeName: string, variablesReference = 0, evaluateName = name) => ({
      name,
      value,
      typeName,
      variablesReference,
      evaluateName,
    });
    h.debug_scopes = () => [{ name: "Locals", variablesReference: 100, expensive: false }];
    h.debug_variables = ({ reference }) =>
      reference === 100
        ? [value("order", "Order(1001)", "Order", 1), value("total", "47.74", "float")]
        : [value("status", "'PAID'", "str", 0, "order.status"), value("total", "47.74", "float", 0, "order.total")];
    h.debug_evaluate_in = ({ expression }) => value(String(expression), "'PAID'", "str");
    const services = "/src/workbench/contributions.ts";
    const { editorService, toolWindowService } = await import(/* @vite-ignore */ services);
    await editorService().openFile(path, { focus: true });
    while (!document.querySelector(".cm-content")) await new Promise(requestAnimationFrame);
    const { view } = (document.querySelector(".cm-content") as HTMLElement & { cmTile: { view: EditorView } }).cmTile;
    const text = "def checkout(order):\n    total = order.total\n    return total\n";
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    const debug = "/src/features/debugger/state.ts";
    const { adoptSession, publishContext, selectFrame } = await import(/* @vite-ignore */ debug);
    adoptSession(91, {
      name: "Checkout",
      adapter: "debugpy",
      status: "paused",
      selectedFrame: 11,
      frames: [{ id: 11, name: "checkout", path, line: 2, column: 0, presentationHint: null }],
    });
    await selectFrame(91, 11);
    publishContext();
    toolWindowService().show("debug", true);
  });
  const line = (n: number) => page.locator(".cm-editor .cm-line").nth(n);
  await line(0).getByText("order: Order(1001)").click();
  const hint = page.locator(".cm-lsp-hint");
  await hint.getByRole("button", { name: "Expand value" }).click();
  await hint.getByRole("treeitem").filter({ hasText: "status" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add as Inline Watch" }).click();
  await page.keyboard.press("Escape");

  // On the line the value was clicked on, not the execution line.
  await expect(line(0)).toContainText("order.status: 'PAID'");
  await expect(line(2)).not.toContainText("order.status");
  const variables = page.getByRole("region", { name: "Debug", exact: true }).getByRole("tree", { name: "Variables" });
  const row = variables.getByRole("treeitem").filter({ hasText: "checkout.py:1" });
  await expect(row).toContainText("order.status");

  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit Inline Watch…" }).click();
  await page.getByRole("textbox", { name: "Expression:" }).fill("order.status.lower()");
  await page.keyboard.press("Enter");
  await expect(line(0)).toContainText("order.status.lower(): 'PAID'");

  await line(0).getByText("order.status.lower()").hover();
  await line(0).getByRole("button", { name: "Remove Inline Watch" }).click();
  await expect(line(0)).not.toContainText("order.status");
  await expect(row).toBeHidden();
});
