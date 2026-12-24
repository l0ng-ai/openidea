import type { Locator, Page } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

/**
 * What `src-tauri/src/wheel_device.rs` reports for a mouse with a notched wheel (true) or a trackpad.
 * Turns the setting on too: the browser build has no settings to read it from.
 */
const useNotchedWheel = (page: Page, notched = true) =>
  page.evaluate(async (detail) => {
    const path = "/src/platform/smoothWheel.ts";
    const { setSmoothWheel } = await import(/* @vite-ignore */ path);
    setSmoothWheel(true);
    window.dispatchEvent(new CustomEvent("ide:wheel-device", { detail }));
  }, notched);

const top = (el: Locator) => el.evaluate((node) => node.scrollTop);

/** Turns the wheel over `el` and returns the positions each element in `watch` passes through. */
async function notch(page: Page, el: Locator, deltaY: number, watch: Locator[] = [el]) {
  const box = (await el.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 200));
  const samplers = [];
  for (const w of watch) {
    // oxlint-disable-next-line no-await-in-loop -- every sampler runs before the wheel turns
    const sampler = await w.evaluateHandle((node) => {
      const seen = [node.scrollTop];
      const sample = () => {
        if (node.scrollTop !== seen.at(-1)) seen.push(node.scrollTop);
        frame = requestAnimationFrame(sample);
      };
      let frame = requestAnimationFrame(sample);
      return () => {
        cancelAnimationFrame(frame);
        return seen;
      };
    });
    samplers.push(sampler);
  }
  await page.mouse.wheel(0, deltaY);
  await page.waitForTimeout(600);
  return Promise.all(samplers.map((sampler) => sampler.evaluate((stop) => stop())));
}

/** Positions in between, all in the direction of the wheel. */
function expectGradual(seen: number[]) {
  expect(seen.length, seen.join(", ")).toBeGreaterThan(3);
  const up = seen.at(-1)! < seen[0]!;
  expect(seen).toEqual(seen.toSorted((a, b) => (up ? b - a : a - b)));
}

const LINES = Array.from({ length: 600 }, (_, i) => `line ${i}`).join("\n");

async function openText(page: Page, name: string, text: string) {
  const editor = await openFromTree(page, name);
  await page.evaluate(
    async ({ name, text }) => {
      const api = "/src/editor/api.ts";
      const { editorsFor } = await import(/* @vite-ignore */ api);
      const { view } = editorsFor(`/dev/acme-api/${name}`)[0];
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 } });
    },
    { name, text },
  );
  return editor;
}

test("animates a notch in the editor, and nothing once a trackpad is used", async ({ workbench: page }) => {
  const scroller = (await openText(page, "README.md", LINES)).locator(".cm-scroller").first();
  await expect(scroller).toBeVisible();
  await useNotchedWheel(page);
  const [seen] = await notch(page, scroller, 200);
  expectGradual(seen!);
  expect(seen!.at(-1)).toBe(200);

  await useNotchedWheel(page, false);
  const cancelled = page.evaluate(
    () =>
      new Promise((resolve) =>
        window.addEventListener("wheel", (e) => setTimeout(() => resolve(e.defaultPrevented)), { once: true }),
      ),
  );
  await page.mouse.wheel(0, 30);
  expect(await cancelled).toBe(false);
  await expect.poll(() => top(scroller)).toBe(230);
});

test("keeps both panes of a side-by-side diff together", async ({ workbench: page }) => {
  await page.evaluate(async (text) => {
    const input = "/src/features/vcs/diffInput.ts";
    const { openDiff } = await import(/* @vite-ignore */ input);
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", collapse: false }));
    await openDiff({
      path: "/dev/acme-api/a.ts",
      left: { type: "text", text, label: "HEAD" },
      right: { type: "text", text: text.replace("line 3\n", "changed\n"), label: "Working tree" },
    });
  }, LINES);
  const panes = page.locator(".cm-merge-a .cm-scroller, .cm-merge-b .cm-scroller");
  await expect(panes).toHaveCount(2);
  const [a, b] = [panes.nth(0), panes.nth(1)];
  await expect(page.getByRole("toolbar", { name: "Diff", exact: true })).toContainText("1 difference");
  await useNotchedWheel(page);
  const start = await top(b);
  const [left, right] = await notch(page, b, 200, [a, b]);
  expectGradual(right!);
  expectGradual(left!);
  expect(right!.at(-1)).toBe(start + 200);
  expect(left!.at(-1)).toBe(right!.at(-1));
});

test("animates both sides of a Markdown split", async ({ workbench: page }) => {
  const text = Array.from({ length: 300 }, (_, i) => `## Heading ${i}\n\nParagraph ${i}\n`).join("\n");
  const editor = await openText(page, "README.md", text);
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actions);
    await executeAction("markdown.editorAndPreview");
  });
  const source = editor.locator(".cm-scroller").first();
  const preview = page.locator("[data-preview-blocks]").locator("..");
  await expect(preview).toBeVisible();
  await expect(preview.getByText("Heading 0", { exact: true })).toBeVisible();
  await useNotchedWheel(page);
  const [src, followed] = await notch(page, source, 400, [source, preview]);
  expectGradual(src!);
  expect(src!.at(-1)).toBe(400);
  expectGradual(followed!);

  const before = await top(preview);
  const [seen] = await notch(page, preview, 300);
  expectGradual(seen!);
  expect(Math.abs(seen!.at(-1)! - before - 300)).toBeLessThanOrEqual(1);
});

test("animates a tree", async ({ page }) => {
  await page.goto("/e2e/treeSticky.html");
  const tree = page.getByRole("tree", { name: "Sticky fixture" });
  await expect(tree.getByRole("treeitem").first()).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/platform/smoothWheel.ts";
    const { installSmoothWheel } = await import(/* @vite-ignore */ path);
    installSmoothWheel(window);
  });
  await useNotchedWheel(page);
  const [seen] = await notch(page, tree, 480);
  expectGradual(seen!);
  expect(seen!.at(-1)).toBe(480);
});

/** The real Run console following output that arrives every `data-every` frames. */
async function streamingConsole(page: Page) {
  await page.evaluate(async () => {
    const [reactPath, domPath] = ["/node_modules/.vite/deps/react.js", "/node_modules/.vite/deps/react-dom_client.js"];
    const viewPath = "/src/features/run/ConsoleView.tsx";
    const modelPath = "/src/features/run/console.ts";
    const react = await import(reactPath);
    const dom = await import(domPath);
    const { createElement, useEffect, useState } = react.default ?? react;
    const { createRoot } = dom.default ?? dom;
    const { ConsoleView } = await import(viewPath);
    const { ConsoleModel } = await import(modelPath);
    const model = new ConsoleModel();
    model.append({ kind: "stdout", text: "output\n".repeat(300) });
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;z-index:99999;display:flex;height:300px;background:white";
    host.dataset.every = "1";
    document.body.append(host);
    function Console() {
      const [follow, onFollowChange] = useState(true);
      const [version, setVersion] = useState(1);
      useEffect(() => {
        let count = 0;
        let frame = requestAnimationFrame(function add() {
          frame = requestAnimationFrame(add);
          if (++count % Number(host.dataset.every)) return;
          model.append({ kind: "stdout", text: "more\n" });
          model.flush();
          setVersion((v: number) => v + 1);
        });
        return () => cancelAnimationFrame(frame);
      }, []);
      useEffect(() => {
        host.dataset.follow = String(follow);
      }, [follow]);
      return createElement(ConsoleView, { model, version, softWrap: false, follow, onFollowChange, cwd: "/" });
    }
    createRoot(host).render(createElement(Console));
  });
  return page.getByRole("log", { name: "Console", exact: true });
}

test("a notch up leaves the end of a streaming console, and the way down returns to it", async ({
  workbench: page,
}) => {
  const log = await streamingConsole(page);
  await expect(log.locator("[data-index]").first()).toBeVisible();
  await useNotchedWheel(page);
  const following = page.locator("[data-follow]");
  await expect(following).toHaveAttribute("data-follow", "true");
  await notch(page, log, -60);
  await expect(following).toHaveAttribute("data-follow", "false");
  const at = await top(log);
  await page.waitForTimeout(200);
  expect(await top(log)).toBe(at);
  await following.evaluate((host) => (host.dataset.every = "4"));
  await notch(page, log, 100_000);
  await expect(following).toHaveAttribute("data-follow", "true");
});
