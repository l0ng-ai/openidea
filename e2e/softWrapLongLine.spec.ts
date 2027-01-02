import type { EditorView } from "@codemirror/view";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// A minified JSON response pasted into a .txt file: lines of ~15k-59k characters with irregular
// runs of Chinese text and long ASCII tokens. Soft wrap is on by default for *.txt. CodeMirror's
// soft-wrap line gaps put block-height spacer divs inside the line whose modelled heights drifted
// from the DOM, so elementAtHeight (used by posAtCoords and clicks) targeted blocks rendered
// elsewhere and selections landed thousands of characters away on other lines.
const WORDS = ["审批", "撤回", "付款单", "节点", "处理人", "财务共享中心", "下一审批节点", "驳回直达", "合同主体"];

function makeMixedLine(rand: () => number, indent: string, targetLength: number): string {
  let s = `${indent}{"code":"ACK","data":{"tasks":[`;
  let i = 0;
  while (s.length < targetLength - 20) {
    const cjk = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(
      "",
    );
    const asciiLength = 60 + Math.floor(rand() * 320);
    const token = Array.from(
      { length: asciiLength },
      () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_/.-"[Math.floor(rand() * 65)],
    ).join("");
    s += `{"id":"${token}","memo":"${cjk}","n":${i++}},`;
  }
  return `${s.slice(0, targetLength - 1)}}`;
}

function paymentTxt(): string {
  let seed = 7;
  const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const lines: string[] = [];
  for (let i = 0; i < 23; i++) lines.push(`  -H 'X-Request-${i}: value-${i}' \\`);
  lines.push(makeMixedLine(rand, "  ", 15_570), "", "");
  for (let i = 0; i < 22; i++) lines.push(`  -H 'Header-${i}: some-header-value' \\`);
  lines.push(makeMixedLine(rand, "    ", 58_966)); // line 49
  for (let i = 49; i < 74; i++) lines.push(`  --data-raw '{"page":${i},"limit":20}'`);
  lines.push(makeMixedLine(rand, "     ", 13_044));
  return lines.join("\n");
}

declare global {
  interface Window {
    __testEditorView: EditorView;
  }
}
type GlyphPoint = { pos: number; line: number; x: number; y: number };

async function openSoftWrappedTxt(page: Page) {
  const path = "/dev/acme-api/payment-flow-long-line.txt";
  const text = paymentTxt();
  await page.evaluate(
    async ({ path, text }) => {
      const backendModule = "/src/editor/core/backend.ts";
      const contributionsModule = "/src/workbench/contributions.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendModule);
      const { editorService } = await import(/* @vite-ignore */ contributionsModule);
      docBackend().files.set(path, text);
      await editorService().openFile(path);
    },
    { path, text },
  );
  await expect(page.locator(".cm-content:visible").first()).toHaveAttribute(
    "aria-label",
    /payment-flow-long-line\.txt/,
  );
  await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    window.__testEditorView = view;
    view.focus();
  });
  await expect.poll(() => page.evaluate(() => window.__testEditorView.lineWrapping)).toBe(true);
  await page.waitForTimeout(300);
}

async function scrollToFraction(page: Page, frac: number) {
  await page.evaluate(async (f) => {
    const v = window.__testEditorView;
    const max = v.scrollDOM.scrollHeight - v.scrollDOM.clientHeight;
    v.scrollDOM.scrollTop = Math.round(max * f);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, frac);
}

/** Mismatches between browser glyph rectangles (what is drawn) and posAtCoords (what CodeMirror thinks is there). */
async function collectHitErrors(page: Page): Promise<unknown[]> {
  return page.evaluate(() => {
    const v = window.__testEditorView;
    const sc = v.scrollDOM.getBoundingClientRect();
    const walker = document.createTreeWalker(v.contentDOM, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement?.closest(".cm-line") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    const range = document.createRange();
    const bad: Array<{ expected: number; hit: number | null; x: number; y: number }> = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const len = (node as Text).data.length;
      if (len < 40) continue;
      const step = Math.max(5, Math.floor(len / 12));
      for (let off = 2; off < len - 2; off += step) {
        range.setStart(node, off);
        range.setEnd(node, off + 1);
        for (const r of range.getClientRects()) {
          if (r.width < 2 || r.top < sc.top + 30 || r.bottom > sc.bottom - 60 || r.right > sc.right - 120) continue;
          const x = r.left + 3,
            y = (r.top + r.bottom) / 2;
          const expected = v.posAtDOM(node, off);
          const hit = v.posAtCoords({ x, y });
          if (hit === null || Math.abs(hit - expected) > 1) bad.push({ expected, hit, x, y });
        }
      }
    }
    return bad.slice(0, 5);
  });
}

async function sampleGlyphs(page: Page, limit = 40): Promise<GlyphPoint[]> {
  return page.evaluate((limit) => {
    const view = window.__testEditorView;
    const sc = view.scrollDOM.getBoundingClientRect();
    const yMin = sc.top + 45,
      yMax = sc.bottom - 110;
    const xMin = sc.left + 30,
      xMax = sc.right - 260;
    const walker = document.createTreeWalker(view.contentDOM, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement?.closest(".cm-line") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    const range = document.createRange();
    const out: GlyphPoint[] = [];
    let node: Node | null;
    while ((node = walker.nextNode()) && out.length < limit * 3) {
      const len = (node as Text).data.length;
      if (len < 40) continue;
      const step = Math.max(8, Math.floor(len / 12));
      for (let off = 3; off < len - 3 && out.length < limit * 3; off += step) {
        range.setStart(node, off);
        range.setEnd(node, off + 1);
        for (const r of range.getClientRects()) {
          if (r.width < 2 || r.top < yMin || r.bottom > yMax || r.left < xMin || r.right > xMax) continue;
          out.push({
            pos: view.posAtDOM(node, off),
            line: view.state.doc.lineAt(view.posAtDOM(node, off)).number,
            x: r.left + Math.min(3, r.width / 2),
            y: (r.top + r.bottom) / 2,
          });
        }
      }
    }
    return out.slice(0, limit);
  }, limit);
}

test("long soft-wrapped TXT lines keep mouse hit-testing, selection and scrolling aligned", async ({
  workbench: page,
}) => {
  await openSoftWrappedTxt(page);

  // Back-and-forth scrolling through and around the 59k-character line (line 49).
  const fractions = [0.2, 0.5, 0.72, 0.78, 0.8, 0.81, 0.82, 0.825, 0.84, 0.85, 0.8, 0.825, 0.79, 0.83];
  const hitErrors: unknown[] = [];
  for (const frac of fractions) {
    await scrollToFraction(page, frac);
    const errors = await collectHitErrors(page);
    if (errors.length) hitErrors.push({ frac, errors });
  }

  // Wheel down and back up over the long line, then check hit-testing again.
  const scrollerBox = await page.locator(".cm-scroller:visible").first().boundingBox();
  if (scrollerBox) {
    await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2);
    for (const dy of [240, 360, 480, -320, -280]) {
      await page.mouse.wheel(0, dy);
      await page.waitForTimeout(60);
    }
  }
  await page.waitForTimeout(100);
  const wheelErrors = await collectHitErrors(page);
  if (wheelErrors.length) hitErrors.push({ afterWheel: true, errors: wheelErrors });
  expect(hitErrors, "posAtCoords must agree with DOM glyph rects after scrolling and wheeling").toEqual([]);

  // Real clicks on visible characters on line 49, including the region where soft-wrap gaps drifted.
  const clickErrors: unknown[] = [];
  for (const frac of [0.8, 0.825, 0.85]) {
    await scrollToFraction(page, frac);
    const targets = (await sampleGlyphs(page, 8)).filter((p) => p.line === 49).slice(0, 4);
    for (const t of targets) {
      await page.mouse.click(t.x, t.y);
      const got = await page.evaluate(() => {
        const v = window.__testEditorView;
        const head = v.state.selection.main.head;
        return { head, line: v.state.doc.lineAt(head).number };
      });
      if (got.line !== t.line || Math.abs(got.head - t.pos) > 2)
        clickErrors.push({ frac, clickedPos: t.pos, clickedLine: t.line, caretPos: got.head, caretLine: got.line });
    }
  }
  expect(clickErrors, "clicking a visible glyph on line 49 must put the caret at that glyph").toEqual([]);

  // Repeated mouse moves while drag-selecting: on release the caret must match the text under the pointer.
  await scrollToFraction(page, 0.8);
  const pts = (await sampleGlyphs(page, 30)).filter((p) => p.line === 49).slice(0, 5);
  expect(pts.length).toBeGreaterThanOrEqual(3);
  await page.mouse.move(pts[0]!.x, pts[0]!.y);
  await page.mouse.down();
  let releasePoint = { x: pts.at(-1)!.x, y: pts.at(-1)!.y };
  for (let i = 1; i < pts.length; i++) {
    for (let k = 1; k <= 4; k++) {
      const t = k / 4;
      releasePoint = {
        x: pts[i - 1]!.x + (pts[i]!.x - pts[i - 1]!.x) * t,
        y: pts[i - 1]!.y + (pts[i]!.y - pts[i - 1]!.y) * t,
      };
      await page.mouse.move(releasePoint.x, releasePoint.y);
      await page.waitForTimeout(15);
    }
  }
  const expectedAtRelease = await page.evaluate(({ x, y }) => {
    const v = window.__testEditorView;
    const br = document.caretRangeFromPoint(x, y)!;
    const pos = v.posAtDOM(br.startContainer, br.startOffset);
    return { pos, line: v.state.doc.lineAt(pos).number };
  }, releasePoint);
  await page.mouse.up();
  const afterRelease = await page.evaluate(() => {
    const v = window.__testEditorView;
    const { head } = v.state.selection.main;
    return { head, line: v.state.doc.lineAt(head).number };
  });
  expect(afterRelease.line, "released drag caret line must match text under pointer").toBe(expectedAtRelease.line);
  expect(Math.abs(afterRelease.head - expectedAtRelease.pos)).toBeLessThanOrEqual(5);
});

test("a file with a line of several megabytes opens, scrolls and stays editable", async ({ workbench: page }) => {
  const shown = await page.evaluate(async () => {
    const backendModule = "/src/editor/core/backend.ts";
    const contributionsModule = "/src/workbench/contributions.ts";
    const controllerModule = "/src/editor/core/controller.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const { editorService } = await import(/* @vite-ignore */ contributionsModule);
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const path = "/dev/acme-api/report.txt";
    const image = "iVBORw0KGgoAAAANSUhEUgAAB4AA/+x9".repeat(15_000_000 / 32);
    docBackend().files.set(path, `before\n${image}\n${"after\n".repeat(200)}`);
    await editorService().openFile(path);
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    while (!editorController().activeSlot?.view) await frame();
    const view: EditorView = editorController().activeSlot.view;
    await frame();
    const drawn = view.contentDOM.textContent!.length;
    view.scrollDOM.scrollLeft = view.scrollDOM.scrollWidth / 2;
    await frame();
    const sideways = view.posAtCoords({ x: 700, y: view.coordsAtPos(view.visibleRanges[0]!.from)!.top + 30 }, false);
    const drawnAt = view.coordsAtPos(sideways)!.left;
    const end = view.state.doc.line(2).to;
    view.dispatch({ selection: { anchor: end }, scrollIntoView: true });
    await frame();
    await frame();
    const caret = view.coordsAtPos(end)!.left;
    const { left, right } = view.scrollDOM.getBoundingClientRect();
    view.dispatch({ changes: { from: 0, insert: "x" } });
    return {
      drawn,
      sideways,
      drawnAt,
      endInView: caret > left && caret <= right,
      length: view.state.doc.line(2).length,
    };
  });
  expect(shown.drawn).toBeLessThan(50_000);
  expect(shown.sideways).toBeGreaterThan(1_500_000);
  expect(Math.abs(shown.drawnAt - 700)).toBeLessThan(20);
  expect(shown.endInView).toBe(true);
  expect(shown.length).toBe(15_000_000);
});
