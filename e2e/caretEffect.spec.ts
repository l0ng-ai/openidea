import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import type { SettingSchema } from "../src/features/plugins/settings";
import { expect, test } from "./fixtures";

async function openCaretEditor(page: Page, probe?: string, properties: SettingSchema[] = []) {
  const id = "fixture.caret";
  const path = "/caret-effect-probe/index.html";
  const fixture = probe ?? (await readFile("crates/ide-plugin/tests/fixtures/caret-effect/web/index.html", "utf8"));
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  await page.route(`**${path}?openidea=caret`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: fixture.replace("<body>", () => `<body><script>(${bridge})(null);</script>`),
    }),
  );
  await page.evaluate(async () => {
    const backend = "/src/editor/core/backend.ts";
    const services = "/src/workbench/contributions.ts";
    const file = "/dev/acme-api/caret.txt";
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(file, "alpha\nbravo\ncharlie\n".repeat(80));
    await (await import(/* @vite-ignore */ services)).editorService().openFile(file);
  });
  const editor = page.locator(".cm-editor").first();
  const frame = page.locator(`iframe[data-plugin-webview="${id}"]`);
  const content = editor.locator(".cm-content");
  await content.focus();
  await expect(frame).toHaveCount(0);
  await page.evaluate(
    async ({ id, path, properties }) => {
      const backend = "/src/features/plugins/backend.ts";
      const store = "/src/features/plugins/store.ts";
      const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backend);
      const base = createMemoryPluginsBackend();
      const template = (await base.list()).plugins[0];
      setPluginsBackend({ ...base, webPageUrl: async () => path });
      (await import(/* @vite-ignore */ store)).usePlugins.setState({
        plugins: [{ ...template, id, status: "static", enabled: true, hasCode: false }],
        ui: [
          { pluginId: id, point: "caretEffects", key: "probe", decl: { id: "probe", web: "web/index.html" } },
          ...(properties.length
            ? [{ pluginId: id, point: "settings", key: "settings", decl: { title: "Caret probe", properties } }]
            : []),
        ],
      });
    },
    { id, path, properties },
  );
  await expect(frame).toHaveAttribute("data-active", "");
  return { editor, content, frame };
}

test("applied controls reach the existing caret renderer together with the theme", async ({ workbench: page }) => {
  const probe = `<body><script>
    let updates = 0;
    openidea.onThemeChange(() => {
      const { mode, speed, glow, ink } = openidea.caret.settings;
      const color = openidea.theme.vars["--openidea-plugin-color-ink"];
      document.body.dataset.controls = [mode, speed, glow, ink, color].join("/");
      document.body.dataset.updates = String(++updates);
    });
    openidea.caret.render(({ carets }) => carets.length > 0);
  </script></body>`;
  const { frame } = await openCaretEditor(page, probe, [
    { key: "mode", title: "Mode", type: "string", options: ["slow", "fast"], default: "slow" },
    { key: "speed", title: "Speed", type: "number", presentation: "slider", minimum: 0, maximum: 2, default: 1 },
    { key: "glow", title: "Glow", type: "boolean", default: true },
    { key: "ink", title: "Ink", type: "string", presentation: "color", default: "#123456" },
  ]);
  const body = frame.contentFrame().locator("body");
  await expect(body).toHaveAttribute("data-controls", "slow/1/true/#123456/#123456");
  const apply = (ink: string) =>
    page.evaluate(async (ink) => {
      const project = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ project);
      const { settings } = useProject.getState();
      const values = { mode: "fast", speed: 1.5, glow: false, ink };
      useProject.setState({ settings: { ...settings, plugins: { ...settings?.plugins, "fixture.caret": values } } });
    }, ink);
  await apply("#123456");
  await expect(body).toHaveAttribute("data-controls", "fast/1.5/false/#123456/#123456");
  await apply("#abcdef");
  await expect(body).toHaveAttribute("data-controls", "fast/1.5/false/#abcdef/#abcdef");
  expect(Number(await body.getAttribute("data-updates"))).toBeGreaterThan(2);
});

test("a sandboxed effect follows the focused split and releases the native layer", async ({ workbench: page }) => {
  const { editor, content, frame } = await openCaretEditor(page);
  await expect(frame).toHaveCSS("pointer-events", "none");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  await expect(editor.locator(".cm-cursorLayer")).toHaveCSS("opacity", "0");
  await page.keyboard.type("X");
  await expect(content.locator(".cm-line").first()).toHaveText("Xalpha");
  await page.evaluate(async () => {
    const api = "/src/editor/api.ts";
    const { view } = (await import(/* @vite-ignore */ api)).activeEditor();
    const selection = view.state.selection.constructor;
    view.dispatch({ selection: selection.create([selection.cursor(1), selection.cursor(9)]) });
  });
  const drawn = frame.contentFrame().locator(".caret");
  await expect(drawn).toHaveCount(2);
  const alignmentError = async () => {
    const native = await editor.locator(".cm-cursor-primary").evaluate((n) => n.getBoundingClientRect().toJSON());
    const mark = await drawn.first().boundingBox();
    if (!mark) return Infinity;
    return Math.max(Math.abs(mark.x - native.x), Math.abs(mark.y - native.y));
  };
  await expect.poll(alignmentError).toBeLessThan(1);
  await editor.locator(".cm-scroller").evaluate((el) => {
    el.scrollTop = 6;
  });
  await expect.poll(() => editor.locator(".cm-scroller").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect.poll(alignmentError).toBeLessThan(1);
  await page.keyboard.press("Shift+ArrowRight");
  await expect(frame).not.toHaveAttribute("data-active");
  await page.keyboard.press("ArrowRight");
  await expect(frame).toHaveAttribute("data-active", "");
  await content.dispatchEvent("compositionstart");
  await expect(frame).not.toHaveAttribute("data-active");
  await content.dispatchEvent("compositionend");
  await expect(frame).toHaveAttribute("data-active", "");
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    await (await import(/* @vite-ignore */ actions)).executeAction("editor.splitRight");
  });
  await expect(frame).toHaveCount(2);
  const panes = page.locator("[data-pane-id]");
  await panes.last().locator(".cm-content").focus();
  await expect(panes.last().locator("iframe")).toHaveAttribute("data-active", "");
  await expect(panes.first().locator("iframe")).not.toHaveAttribute("data-active");
  await page.evaluate(async () => {
    const store = "/src/features/plugins/store.ts";
    (await import(/* @vite-ignore */ store)).usePlugins.setState({ ui: [], plugins: [] });
  });
  await expect(frame).toHaveCount(0);
  await expect(panes.last().locator(".cm-cursorLayer")).not.toHaveCSS("opacity", "0");
});

for (const action of ["editor.splitRight", "editor.splitDown"]) {
  test(`${action} passes a frame-local entry point on clicks between panes`, async ({ workbench: page }) => {
    const probe = `<body><script>
      let entries = 0;
      openidea.caret.render(({ carets, width, height, focused }) => {
        if (!focused) { delete document.body.dataset.entry; }
        const c = carets.find(r => r.primary);
        if (c && c.fromX !== undefined) {
          document.body.dataset.entries = String(++entries);
          const distances = [c.fromX, c.fromY, width - c.width - c.fromX, height - c.height - c.fromY];
          document.body.dataset.entry = ["left", "top", "right", "bottom"][distances.findIndex(d => Math.abs(d) < 1)];
        }
        return !!c;
      });
    </script></body>`;
    const { frame } = await openCaretEditor(page, probe);
    await page.evaluate(async (id) => {
      const actions = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actions)).executeAction(id);
    }, action);
    await expect(frame).toHaveCount(2);
    const panes = page.locator("[data-pane-id]");
    const a = panes.first();
    const b = panes.last();
    const one = a.locator("iframe[data-plugin-webview='fixture.caret']");
    const two = b.locator("iframe[data-plugin-webview='fixture.caret']");
    const horizontal = action === "editor.splitRight";
    const click = { position: { x: 20, y: 8 } };
    await a.locator(".cm-content .cm-line").nth(3).click(click);
    await expect(one).toHaveAttribute("data-active", "");
    await b.locator(".cm-content .cm-line").nth(5).click(click);
    await expect(two).toHaveAttribute("data-active", "");
    await expect(two.contentFrame().locator("body")).toHaveAttribute("data-entry", horizontal ? "left" : "top");
    await expect(one).not.toHaveAttribute("data-active");
    await a.locator(".cm-content .cm-line").nth(4).click(click);
    await expect(one).toHaveAttribute("data-active", "");
    await expect(one.contentFrame().locator("body")).toHaveAttribute("data-entry", horizontal ? "right" : "bottom");
    await expect(two).not.toHaveAttribute("data-active");

    // Return to the same two positions in one task, before the intermediate
    // pane gets an animation frame. Count entries so a stale edge cannot pass.
    const body = one.contentFrame().locator("body");
    for (let i = 0; i < 3; i++) {
      const before = Number(await body.getAttribute("data-entries"));
      await panes.evaluateAll((elements) => {
        const click = (pane: Element, row: number) => {
          const line = pane.querySelectorAll(".cm-content .cm-line")[row]!;
          const box = line.getBoundingClientRect();
          const event = { clientX: box.left + 20, clientY: box.top + 8, bubbles: true, cancelable: true, detail: 1 };
          line.dispatchEvent(new MouseEvent("mousedown", { ...event, buttons: 1 }));
          line.dispatchEvent(new MouseEvent("mouseup", event));
        };
        click(elements.at(-1)!, 5);
        click(elements[0]!, 4);
      });
      await expect.poll(async () => Number(await body.getAttribute("data-entries"))).toBeGreaterThan(before);
      await expect(body).toHaveAttribute("data-entry", horizontal ? "right" : "bottom");
    }
  });
}

const selectionProbe = `<body><script>
  openidea.caret.render(({ carets, dragging }) => {
    const caret = carets.find(r => r.primary);
    const data = document.body.dataset;
    if (!dragging && caret && Number.isFinite(caret.fromY) && caret.y !== caret.fromY) {
      data.motion = caret.y > caret.fromY ? "down" : "up";
    }
    if (!caret) { data.rest = data.motion ?? "idle"; }
    return !!caret;
  });
</script></body>`;

test("fast gutter drags keep their final caret motion after release", async ({ workbench: page }) => {
  const { frame, content } = await openCaretEditor(page, selectionProbe);
  const body = frame.contentFrame().locator("body");
  await page.evaluate(async () => {
    const api = "/src/editor/api.ts";
    const { view } = (await import(/* @vite-ignore */ api)).activeEditor();
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.line(2).from } });
  });
  await expect(frame).not.toHaveAttribute("data-active");
  const sweep = (start: number, end: number) =>
    page.evaluate(
      async ({ start, end }) => {
        const api = "/src/editor/api.ts";
        const { view } = (await import(/* @vite-ignore */ api)).activeEditor();
        const root: HTMLElement = view.dom;
        const cells = [...root.querySelectorAll(".cm-lineNumbers .cm-gutterElement")];
        const point = (n: number) => {
          const cell = cells.find((el) => el.textContent === String(n))!;
          const rect = cell.getBoundingClientRect();
          return { cell, coords: { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 } };
        };
        const a = point(start);
        const b = point(end);
        // Keep the move and release in one task so the browser cannot paint in between.
        a.cell.dispatchEvent(new MouseEvent("mousedown", { ...a.coords, buttons: 1, bubbles: true, cancelable: true }));
        view.contentDOM.blur();
        window.dispatchEvent(new MouseEvent("mousemove", { ...b.coords, buttons: 1 }));
        window.dispatchEvent(new MouseEvent("mouseup", b.coords));
        const { from, to } = view.state.selection.main;
        return view.state.sliceDoc(from, to);
      },
      { start, end },
    );
  expect(await sweep(2, 3)).toBe("bravo\ncharlie\n");
  await expect(body).toHaveAttribute("data-motion", "down");
  expect(await sweep(4, 2)).toBe("bravo\ncharlie\nalpha\n");
  await expect(body).toHaveAttribute("data-motion", "up");
  await expect(body).toHaveAttribute("data-rest", "up");
  await expect(frame).not.toHaveAttribute("data-active");
  await content
    .locator(".cm-line")
    .nth(5)
    .click({ position: { x: 15, y: 8 } });
  await expect(body).toHaveAttribute("data-motion", "down");
  await expect(frame).toHaveAttribute("data-active", "");
});

test("clicks outside and inside settled selections resume from the moving end", async ({ workbench: page }) => {
  const { frame, content } = await openCaretEditor(page, selectionProbe);
  const body = frame.contentFrame().locator("body");
  const click = (row: number) =>
    content
      .locator(".cm-line")
      .nth(row - 1)
      .click({ position: { x: 15, y: 8 } });
  const extend = async () => {
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    await expect(frame).not.toHaveAttribute("data-active");
  };
  await click(2);
  await extend();
  await expect(body).toHaveAttribute("data-rest", "idle");
  await click(6);
  await expect(body).toHaveAttribute("data-motion", "down");
  await extend();
  await expect(body).toHaveAttribute("data-rest", "down");
  // Clicking inside selected text collapses on mouseup, from row 8, not row 6.
  await click(7);
  await expect(body).toHaveAttribute("data-motion", "up");
  await expect(frame).toHaveAttribute("data-active", "");
});

for (const button of ["left", "middle"] as const) {
  test(`a held ${button} drag draws selection heads until release`, async ({ workbench: page }) => {
    const { frame } = await openCaretEditor(page);
    const drawn = frame.contentFrame().locator(".caret");
    const { from, to } = await page.evaluate(async () => {
      const api = "/src/editor/api.ts";
      const { view } = (await import(/* @vite-ignore */ api)).activeEditor();
      const point = (line: number, column: number) => {
        const rect = view.coordsAtPos(view.state.doc.line(line).from + column);
        return { x: rect.left + 0.5, y: (rect.top + rect.bottom) / 2 };
      };
      return { from: point(2, 1), to: point(4, 4) };
    });
    const selected = () =>
      page.evaluate(async () => {
        const api = "/src/editor/api.ts";
        const { view } = (await import(/* @vite-ignore */ api)).activeEditor();
        return view.state.selection.ranges.map((r: { from: number; to: number }) => view.state.sliceDoc(r.from, r.to));
      });
    const expected = button === "left" ? ["ravo\ncharlie\nalph"] : ["rav", "har", "lph"];
    await page.mouse.move(from.x, from.y);
    await page.mouse.down({ button });
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await expect.poll(selected).toEqual(expected);
    await expect(frame).toHaveAttribute("data-active", "");
    await expect(drawn).toHaveCount(expected.length);
    await expect
      .poll(async () => {
        const last = await drawn.last().boundingBox();
        return last ? Math.abs(last.y + last.height / 2 - to.y) : Infinity;
      })
      .toBeLessThan(1);
    await page.mouse.up({ button });
    await expect(frame).not.toHaveAttribute("data-active");
    await expect(drawn).toHaveCount(0);
    expect(await selected()).toEqual(expected);
  });
}
