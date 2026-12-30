import { expect, stubDesktop, test } from "./fixtures";

test("Find in Files previews keep the backend's colours of a language without an editor mode", async ({
  workbench: page,
}, info) => {
  await stubDesktop(page);
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.evaluate(async () => {
    const path = "/dev/acme-api/player.gd";
    const source = [
      "extends CharacterBody2D",
      "",
      "const SPEED = 300.0",
      "",
      "func take_damage(amount):",
      "\thealth -= amount",
      "\tif health <= 0:",
      '\t\tprint("game over")',
      "\t\tqueue_free()",
    ].join("\n");
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    docBackend().files.set(path, source);
    const kinds = ["keyword", "number", "string", "functionCall"];
    const token = /\b(extends|const|func|if)\b|\b(\d[\d.]*)|("[^"]*")|\b(\w+)(?=\()/g;
    const h = window.__ipc.handlers;
    h.text_highlights = () => ({
      kinds,
      data: [...source.matchAll(token)].flatMap((m) => [
        m.index,
        m.index + m[0].length,
        m.slice(1).findIndex((group) => group !== undefined),
      ]),
    });
    h.search_validate = () => null;
    h.search_start = ({ query, onEvent }) => {
      if ((query as { pattern: string }).pattern !== "health") return null;
      setTimeout(() => {
        window.__ipc.send(onEvent, {
          type: "file",
          file: {
            path,
            relPath: "player.gd",
            matches: [{ line: 6, text: "\tif health <= 0:", ranges: [[4, 10]], textOffset: 0 }],
          },
        });
        window.__ipc.send(onEvent, {
          type: "done",
          summary: { files: 1, matches: 1, limitHit: false, cancelled: false, elapsedMs: 1 },
        });
      }, 0);
      return null;
    };
  });
  await page.keyboard.press("Meta+Shift+f");
  const dialog = page.getByRole("dialog", { name: "Find in Files" });
  await dialog.getByRole("textbox", { name: "Text to find" }).fill("health");
  await dialog.getByRole("option").click();
  const line = dialog.locator(".cm-line", { hasText: "func take_damage" });
  await expect(line).toBeVisible();
  await expect(line.locator("span").first()).toHaveText("func");
  const colours = await line.evaluate((element) =>
    [element, element.querySelector("span")!].map((el) => getComputedStyle(el).color),
  );
  expect(colours[1]).not.toBe(colours[0]);
  await dialog.screenshot({ path: info.outputPath("preview.png"), animations: "disabled" });
});
