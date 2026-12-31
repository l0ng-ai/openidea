import { expect, stubDesktop, test } from "./fixtures";

test("Find in Files names the function a result is in without squeezing the result", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 620, height: 640 });
  await stubDesktop(page);
  await page.evaluate(() => {
    const path = "/dev/acme-api/src/OrderService.java";
    const text = [
      "class OrderService {",
      "  private final OrderStore store;",
      "  Order place(Order order) {",
      "    store.save(order);",
      "    return order;",
      "  }",
      "  void cancelEveryOrderThatIsStillWaitingForItsPayment() {",
      "    store.removeUnpaid();",
      "  }",
      "}",
    ];
    const extent = (name: string, from: number, to: number) => ({
      name,
      range: { start: { line: from, col: 2 }, end: { line: to, col: 3 } },
    });
    const h = window.__ipc.handlers;
    h.search_validate = () => null;
    h.fs_read_text = () => text.join("\n");
    h.syntax_functions = () => [extent("place", 2, 5), extent("cancelEveryOrderThatIsStillWaitingForItsPayment", 6, 8)];
    h.search_start = ({ onEvent }) => {
      const matches = [1, 3, 7].map((line) => ({
        line,
        text: text[line],
        ranges: [[text[line]!.indexOf("store"), text[line]!.indexOf("store") + 5]],
        textOffset: 0,
      }));
      window.__ipc.send(onEvent, { type: "file", file: { path, relPath: "src/OrderService.java", matches } });
      window.__ipc.send(onEvent, {
        type: "done",
        summary: { files: 1, matches: 3, limitHit: false, cancelled: false, elapsedMs: 4 },
      });
      return null;
    };
  });
  await page.keyboard.press("Meta+Shift+f");
  const dialog = page.getByRole("dialog", { name: "Find in Files" });
  await dialog.getByRole("textbox", { name: "Text to find" }).fill("store");
  const rows = dialog.getByRole("listbox", { name: "Matches" }).getByRole("option");
  await expect(rows).toHaveText([
    "private final OrderStore store;OrderService.java 2",
    "store.save(order);placeOrderService.java 4",
    "store.removeUnpaid();cancelEveryOrderThatIsStillWaitingForItsPaymentOrderService.java 8",
  ]);

  // A long name is cut; the code keeps its place, and the file and line stay whole.
  const row = (await rows.nth(2).boundingBox())!;
  const label = rows.nth(2).getByTitle("cancelEveryOrderThatIsStillWaitingForItsPayment");
  const name = (await label.boundingBox())!;
  expect(name.width).toBeLessThanOrEqual(row.width * 0.2 + 1);
  expect(name.x - row.x).toBeGreaterThan(row.width * 0.4);
  const file = (await rows.nth(2).getByTitle("src/OrderService.java").boundingBox())!;
  expect(file.x).toBeGreaterThanOrEqual(name.x + name.width);
  expect(file.x + file.width).toBeLessThanOrEqual(row.x + row.width);
});
