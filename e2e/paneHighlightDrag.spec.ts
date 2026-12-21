import type { EditorView } from "@codemirror/view";
import { expect, test, type Page } from "@playwright/test";

async function dragSelection(page: Page) {
  return page.locator("[data-editor-host] .cm-content:visible").evaluate(async (el) => {
    const { view } = (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile;
    const doc = view.state.doc;
    const start = doc.line(305).from + 4;
    const end = doc.line(313).from + 4;
    view.dispatch({ selection: { anchor: start } });
    view.focus();
    const a = view.coordsAtPos(start)!;
    const b = view.coordsAtPos(end)!;
    const x = a.left + 0.1;
    const y = (a.top + a.bottom) / 2;
    const target = document.elementFromPoint(x, y)!;
    if (!el.contains(target)) throw new Error("Drag origin is outside the source editor");
    const send = (type: string, dy: number) =>
      (type === "mousedown" ? target : document).dispatchEvent(
        new MouseEvent(type, {
          view: window,
          bubbles: true,
          cancelable: true,
          detail: 1,
          button: 0,
          buttons: type === "mouseup" ? 0 : 1,
          clientX: x,
          clientY: y + dy,
        }),
      );
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    const frames: number[] = [];
    let last = await frame();
    send("mousedown", 0);
    for (let i = 1; i <= 40; i++) {
      const step = i % 16;
      send("mousemove", ((b.top - a.top) * Math.min(step, 16 - step)) / 8);
      const now = await frame();
      frames.push(now - last);
      last = now;
    }
    send("mouseup", b.top - a.top);
    const selection = view.state.selection.main;
    return {
      range: [selection.from, selection.to],
      expected: [start, end],
      medianMs: frames.sort((a, b) => a - b)[20]!,
    };
  });
}

async function measureDrag(page: Page) {
  const first = await dragSelection(page);
  expect(first.range).toEqual(first.expected);
  const samples = [first.medianMs];
  for (let attempt = 0; attempt < 2; attempt++) {
    const drag = await dragSelection(page);
    expect(drag.range).toEqual(first.range);
    samples.push(drag.medianMs);
  }
  return { range: first.range, samples, medianMs: samples.toSorted((a, b) => a - b)[1]! };
}

/** Measures again while over `limit`: a scheduling burst passes, a real slowdown stays over it. */
async function measureDragWithin(page: Page, limit: number) {
  let best = await measureDrag(page);
  for (let attempt = 0; attempt < 2 && best.medianMs >= limit; attempt++) {
    const next = await measureDrag(page);
    expect(next.range).toEqual(best.range);
    if (next.medianMs < best.medianMs) best = next;
  }
  return best;
}

test("dragging in a large file after visiting Markdown and hiding an Agent search", async ({
  page,
  browserName,
}, info) => {
  test.slow();
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  // The start-up splash covers the editor until it has faded out.
  await expect(page.locator("#splash")).toHaveCount(0);
  const source = "/dev/acme-api/catalog.html";
  await page.evaluate(async (path) => {
    const backendPath = "/src/editor/core/backend.ts";
    const contribPath = "/src/workbench/contributions.ts";
    (await import(backendPath))
      .docBackend()
      .files.set(
        path,
        Array.from({ length: 1500 }, (_, i) => `<tr><td>Product ${i}</td><td>Available</td></tr>`).join("\n"),
      );
    await (await import(contribPath)).editorService().openFile(path, { selection: { line: 304, col: 4 }, focus: true });
  }, source);
  const baseline = await measureDrag(page);

  await page.getByRole("treeitem", { name: "README.md", exact: true }).dblclick();
  await expect(page.getByRole("document", { name: "Markdown preview" })).toBeVisible();
  await page.getByRole("tab", { name: "catalog.html" }).click();
  await page.evaluate(async () => {
    const store = "/src/features/agents/store.ts";
    const sample = "/src/features/agents/sampleConversation.ts";
    (await import(store)).useAgents.setState({ sessionLocation: "toolWindow", loaded: true, error: null });
    (await import(sample)).openSampleConversations(1, 2);
  });
  const dock = page.locator("[data-toolwindow=agents]");
  await dock.locator("[contenteditable=true]").focus();
  await page.keyboard.press("Meta+f");
  const find = dock.getByRole("textbox", { name: "Find in Conversation" });
  await expect(find).toBeFocused();
  await find.pressSequentially("order");
  await expect(find).toHaveValue("order");
  const hits = () => page.evaluate(() => CSS.highlights.get("agent-find")?.size ?? 0);
  await expect.poll(hits).toBeGreaterThan(0);
  const count = await hits();
  // Frame times are compared in WebKit, whose custom highlights made unrelated text expensive to repaint.
  // Chromium on shared runners drops whole 16.7 ms frames too often for a ratio to mean anything.
  const timed = browserName === "webkit";
  const visibleLimit = baseline.medianMs * 1.75 + 5;
  const hiddenLimit = baseline.medianMs * 1.6 + 4;
  const visible = timed ? await measureDragWithin(page, visibleLimit) : await measureDrag(page);
  expect(visible.range).toEqual(baseline.range);
  expect(await hits()).toBe(count);

  await page.evaluate(async () => {
    const module = "/src/workbench/contributions.ts";
    (await import(module)).toolWindowService().hide("agents");
  });
  await expect.poll(() => page.evaluate(() => CSS.highlights.size)).toBe(0);
  const hidden = timed ? await measureDragWithin(page, hiddenLimit) : await measureDrag(page);
  expect(hidden.range).toEqual(baseline.range);
  await info.attach("drag-frame-medians.json", {
    body: JSON.stringify({ fresh: baseline, visible, hidden }),
    contentType: "application/json",
  });
  // Compare repeated drags on the same runner so a scheduling burst cannot determine an entire scenario.
  if (timed) {
    expect(visible.medianMs).toBeLessThan(visibleLimit);
    expect(hidden.medianMs).toBeLessThan(hiddenLimit);
  }
  await page.evaluate(async () => {
    const module = "/src/workbench/contributions.ts";
    (await import(module)).toolWindowService().show("agents", false);
  });
  await expect(find).toHaveValue("order");
  await expect.poll(hits).toBe(count);
});
