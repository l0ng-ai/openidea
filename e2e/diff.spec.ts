/**
 * The diff viewer over a real git repository (`diffRepo.ts`): each case opens
 * HEAD against the working copy and checks the IDEA-style change types of
 * lines and words, the difference count against `git diff`, and that the
 * 10,000-line files open, scroll and navigate in every viewer mode.
 */
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Page } from "@playwright/test";
import type { EditorView } from "@codemirror/view";
import { gitHunks, readSides, tempDiffRepo } from "./diffRepo";
import { expect, test } from "./fixtures";

type Kind = "modified" | "inserted" | "deleted";

interface Opts {
  mode?: "split" | "unified";
  /** Padded panes (true), or panes joined by a curved divider (false, the default). */
  alignChanges?: boolean;
  syncScroll?: boolean;
  collapse?: boolean;
  softWrap?: "follow-editor" | "wrap" | "no-wrap";
  ignore?: "none" | "trim" | "whitespace" | "whitespaceAndLines";
}

let repo = "";
test.beforeAll(() => {
  repo = tempDiffRepo();
});
test.afterAll(() => rmSync(dirname(repo), { recursive: true, force: true }));

const toolbar = (page: Page) => page.getByRole("toolbar", { name: "Diff" });
const counter = (page: Page) =>
  toolbar(page)
    .locator("span")
    .filter({ hasText: /differen|identical|Whitespace-only/ });

/** Opens HEAD ↔ working tree of `path` and waits until the difference count shows; returns the time it took. */
async function openCase(page: Page, path: string, opts: Opts = {}): Promise<number> {
  const { left, right } = readSides(repo, path);
  const options = {
    mode: "split",
    ignore: "none",
    highlight: "words",
    collapse: false,
    alignChanges: true,
    syncScroll: true,
    ...opts,
  };
  const started = Date.now();
  await page.evaluate(
    async ({ path, left, right, options }) => {
      localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify(options));
      const actions = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ actions);
      await executeAction("diff.compareTexts", {
        path,
        title: path,
        left: { text: left, label: "HEAD" },
        right: { text: right, label: "Working tree" },
      });
    },
    { path, left, right, options },
  );
  await expect(counter(page)).toBeVisible({ timeout: 20_000 });
  const elapsed = Date.now() - started;
  // Word highlights land a microtask after both panes exist.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  return elapsed;
}

interface Side {
  lines: Kind[];
  words: [string, Kind][];
}

/** Change types of the rendered lines and words of each pane (`a` / `b`; unified: `b` only). */
async function rendered(page: Page): Promise<{ a: Side; b: Side; deletedChunks: number }> {
  return page
    .locator(".cm-mergeView, .cm-editor.cm-merge-b")
    .first()
    .evaluate(async (el) => {
      // Word highlights are drawn as a layer; read their pieces from the view that draws them.
      const cm = "/src/features/vcs/cm.ts";
      const { diffWordPieces } = await import(/* @vite-ignore */ cm);
      const root = el.closest("[role=region]") ?? el;
      const kind = (e: Element, prefix: string) =>
        (e.className.match(new RegExp(`${prefix}-(modified|inserted|deleted)`))?.[1] ?? null) as Kind | null;
      const side = (cls: string) => {
        const ed = root.querySelector(`.cm-editor.cm-merge-${cls}`);
        const lines = [...(ed?.querySelectorAll(".cm-content > .cm-line") ?? [])]
          .map((l) => kind(l, "cm-diffLine"))
          .filter((k): k is Kind => !!k);
        const view = (ed?.querySelector(".cm-content") as { cmTile?: { view: EditorView } } | null)?.cmTile?.view;
        const words = view
          ? (diffWordPieces(view) as { from: number; to: number; kind: Kind }[]).map(
              (p) => [view.state.sliceDoc(p.from, p.to), p.kind] as [string, Kind],
            )
          : [];
        return { lines, words };
      };
      return { a: side("a"), b: side("b"), deletedChunks: root.querySelectorAll(".cm-diffChunkRows-deleted").length };
    });
}

const differences = (n: number) => (n === 1 ? "1 difference" : `${n} differences`);

async function expectCount(page: Page, path: string, n = gitHunks(repo, path)) {
  await expect(counter(page)).toHaveText(
    new RegExp(`^(${differences(n)}|\\d+ of ${n} differences)(?: · (?:Whitespace-only changes|\\d+ moved blocks?))?$`),
  );
}

const all = (n: number, k: Kind) => Array<Kind>(n).fill(k);

async function shot(page: Page, name: string) {
  const path = test.info().outputPath(`${name}.png`);
  await page.getByRole("region").last().screenshot({ path, animations: "disabled" });
  await test.info().attach(name, { path, contentType: "image/png" });
}

test.describe("small cases (side-by-side, Highlight words)", () => {
  const cases: {
    path: string;
    a: Kind[];
    b: Kind[];
    wordsA?: [string, Kind][];
    wordsB?: [string, Kind][];
  }[] = [
    {
      path: "src/words.ts",
      a: all(2, "modified"),
      b: all(2, "modified"),
      wordsA: [["true", "modified"]],
      wordsB: [
        ["false", "modified"],
        [" x,", "inserted"],
      ],
    },
    { path: "src/insert.ts", a: [], b: all(5, "inserted"), wordsA: [], wordsB: [] },
    { path: "src/delete.ts", a: all(4, "deleted"), b: [], wordsA: [], wordsB: [] },
    {
      path: "docs/readme-zh.md",
      a: ["modified"],
      b: ["modified"],
      wordsA: [["测试", "modified"]],
      wordsB: [["示例", "modified"]],
    },
    {
      path: "docs/emoji.md",
      a: ["modified"],
      b: ["modified"],
      wordsA: [["👋", "modified"]],
      wordsB: [["🌍", "modified"]],
    },
    {
      path: "data/no-eol.txt",
      a: ["modified"],
      b: ["modified"],
      wordsA: [["beta", "modified"]],
      wordsB: [["gamma", "modified"]],
    },
    { path: "src/indent.py", a: all(3, "modified"), b: all(3, "modified") },
    { path: "src/moved.ts", a: all(5, "deleted"), b: all(5, "inserted"), wordsA: [], wordsB: [] },
    { path: "src/new-file.ts", a: [], b: all(6, "inserted"), wordsA: [], wordsB: [] },
    { path: "src/deleted-file.ts", a: all(6, "deleted"), b: [], wordsA: [], wordsB: [] },
  ];
  for (const c of cases)
    test(c.path, async ({ workbench: page }) => {
      await openCase(page, c.path);
      await expectCount(page, c.path);
      const { a, b } = await rendered(page);
      expect(a.lines, "left lines").toEqual(c.a);
      expect(b.lines, "right lines").toEqual(c.b);
      if (c.wordsA) expect(a.words, "left words").toEqual(c.wordsA);
      if (c.wordsB) expect(b.words, "right words").toEqual(c.wordsB);
      if (c.path === "src/moved.ts") await expect(page.locator(".cm-diffMoveLink")).toHaveCount(2);
    });

  test("edited moves link the counterpart and highlight their actual word changes", async ({ workbench: page }) => {
    await openCase(page, "src/moved-edited.ts");
    await expectCount(page, "src/moved-edited.ts");
    await expect(page.locator(".cm-diffMoveLink")).toHaveCount(2);
    await expect(page.locator(".cm-diffMoveEdit-deleted")).toHaveText("parseImpl");
    await expect(page.locator(".cm-diffMoveEdit-inserted")).toHaveText("parseUpdated");
    const link = page.getByRole("button", { name: /Go to moved code at line/ });
    await expect(link).toContainText("(edited)");
    await link.click();
    await expect(page.locator(".cm-merge-b .cm-activeLine")).toContainText("function parse");
  });

  test("a renamed field with a comment added reads as one modified block", async ({ workbench: page }) => {
    await openCase(page, "src/options.ts");
    await expectCount(page, "src/options.ts", 1);
    const { a, b } = await rendered(page);
    expect(a.lines).toEqual(["modified"]);
    expect(b.lines).toEqual(all(6, "modified"));
    expect(a.words).toEqual([["syncScroll", "modified"]]);
    expect(b.words.every(([, k]) => k === "modified")).toBe(true);
    const text = b.words.map(([t]) => t).join("\n");
    expect(text).toMatch(/^\/\*\*\n/);
    expect(text).toMatch(/syncScrolling$/);
    await shot(page, "options");
  });

  test("an edit in the middle of a 44,000-character minified line", async ({ workbench: page }) => {
    const path = "dist/app.min.js";
    await openCase(page, path);
    await expectCount(page, path);
    // Long lines render only around the horizontal viewport: scroll to the edit.
    const { left } = readSides(repo, path);
    const at = left.indexOf("f(1000,") / left.length;
    for (const side of ["a", "b"])
      await page
        .locator(`.cm-editor.cm-merge-${side} .cm-scroller`)
        .evaluate((s, at) => (s.scrollLeft = at * s.scrollWidth - s.clientWidth / 2), at);
    await expect.poll(async () => (await rendered(page)).a.words).toEqual([["f", "modified"]]);
    const { a, b } = await rendered(page);
    expect(a.lines).toEqual(["modified"]);
    expect(b.lines).toEqual(["modified"]);
    expect(b.words).toEqual([["g", "modified"]]);
    await shot(page, "minified");
  });

  test("a final newline added", async ({ workbench: page }) => {
    await openCase(page, "data/add-eol.txt");
    await expectCount(page, "data/add-eol.txt");
    const { a, b } = await rendered(page);
    // IDEA compares lines without their breaks: an empty line inserted, "beta" unchanged.
    expect(a.lines).toEqual([]);
    expect(b.lines).toEqual(["inserted"]);
    await shot(page, "add-eol");
  });

  test("ignoring whitespace hides an indentation-only change", async ({ workbench: page }) => {
    await openCase(page, "src/indent.py", { ignore: "whitespace" });
    await expect(counter(page)).toHaveText("Whitespace-only changes");
    expect((await rendered(page)).b.lines).toEqual([]);
  });

  test("unified viewer shows old lines deleted and new lines inserted", async ({ workbench: page }) => {
    await openCase(page, "src/options.ts", { mode: "unified" });
    await expectCount(page, "src/options.ts", 1);
    const { b, deletedChunks } = await rendered(page);
    expect(deletedChunks).toBe(1);
    expect(b.lines).toEqual(all(6, "inserted"));
    // Old and new lines share the editor's text column: the deleted block must not sit to its right.
    const edges = await page.evaluate(() => {
      const textLeft = (el: Element | null | undefined) => {
        const node = el && document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
        if (!node) return null;
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, 1);
        return range.getBoundingClientRect().left;
      };
      return {
        deleted: textLeft(document.querySelector(".cm-diffChunkRows-deleted > .cm-diffChunkRow")),
        inserted: textLeft(document.querySelector(".cm-line.cm-diffLine-inserted")),
      };
    });
    expect(edges.deleted).not.toBeNull();
    expect(edges.inserted).not.toBeNull();
    expect(Math.abs(edges.deleted! - edges.inserted!)).toBeLessThan(0.5);
    await shot(page, "options-unified");
  });
});

test.describe("10,000-line files", () => {
  test.describe.configure({ timeout: 60_000 });

  const modes: [string, Opts][] = [
    ["padded", {}],
    ["sync scrolling", { alignChanges: false }],
    ["unified", { mode: "unified" }],
    ["collapsed", { collapse: true }],
  ];

  /** Scrolls the diff to the end: the padded panes scroll together, the others from the right (or unified) pane. */
  async function scrollToEnd(page: Page) {
    await page
      .locator(".cm-editor.cm-merge-b")
      .first()
      .evaluate((ed) => {
        const merge = ed.closest<HTMLElement>(".cm-mergeView");
        const s =
          merge && merge.scrollHeight > merge.clientHeight ? merge : ed.querySelector<HTMLElement>(".cm-scroller")!;
        s.scrollTop = s.scrollHeight;
      });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }

  /** Text of the first line fully shown in each pane. */
  async function topLines(page: Page) {
    return page
      .locator(".cm-mergeView")
      .first()
      .evaluate((mv) => {
        const top = (side: string) => {
          const ed = mv.querySelector(`.cm-editor.cm-merge-${side}`)!;
          const r = mv.getBoundingClientRect();
          const s = ed.querySelector(".cm-scroller")!.getBoundingClientRect();
          const y = Math.max(r.top, s.top);
          return [...ed.querySelectorAll(".cm-content > .cm-line")].find((l) => l.getBoundingClientRect().top >= y)
            ?.textContent;
        };
        return [top("a"), top("b")];
      });
  }

  for (const [mode, opts] of modes) {
    test(`scattered edits, inserts and deletes (${mode})`, async ({ workbench: page }) => {
      const path = "big/scattered.ts";
      const ms = await openCase(page, path, opts);
      test.info().annotations.push({ type: "open", description: `${ms} ms` });
      expect(ms, "time to open").toBeLessThan(8_000);
      await expectCount(page, path, 42);
      // The first change is a single edited identifier.
      await page.locator(".cm-editor.cm-merge-b .cm-content").first().click();
      // ⌘↑ opens the Navigation Bar; ⌘Home keeps document navigation in the diff.
      await page.keyboard.press("Meta+Home");
      await expect(page.locator(".cm-editor.cm-merge-b .cm-content").first()).toBeFocused();
      await page.keyboard.press("F7");
      await expect(counter(page)).toHaveText("1 of 42 differences");
      if (opts.mode !== "unified") {
        await expect.poll(async () => (await rendered(page)).a.words).toContainEqual(["compute", "modified"]);
        await expect.poll(async () => (await rendered(page)).b.words).toContainEqual(["computeFast", "modified"]);
      }
      // The last difference is reachable and still highlighted.
      await page.keyboard.press("Meta+End");
      await page.keyboard.press("Shift+F7");
      await expect(counter(page)).toHaveText("42 of 42 differences");
      if (opts.mode === "unified") {
        await expect.poll(async () => (await rendered(page)).b.lines).toContain("inserted");
      } else {
        await expect.poll(async () => (await rendered(page)).b.words).toContainEqual(["computeFast", "modified"]);
      }
      await scrollToEnd(page);
      if (opts.mode !== "unified") {
        const [a, b] = await topLines(page);
        expect(a, "panes line up at the end").toBe(b);
        // Collapsed, the unchanged tail folds away.
        if (!opts.collapse) expect(b).toMatch(/value99\d\d/);
      }
      await shot(page, `scattered-${mode.replace(" ", "-")}`);
    });
  }

  test("every tenth line edited: 1,000 differences", async ({ workbench: page }) => {
    const path = "big/every-tenth.ts";
    const ms = await openCase(page, path, { alignChanges: false });
    test.info().annotations.push({ type: "open", description: `${ms} ms` });
    expect(ms, "time to open").toBeLessThan(8_000);
    await expectCount(page, path, 1_000);
    await scrollToEnd(page);
    const { a, b } = await rendered(page);
    expect(b.words.length).toBeGreaterThan(0);
    expect(b.words.every(([t, k]) => t === "entry" && k === "modified")).toBe(true);
    expect(a.words.every(([t, k]) => t === "item" && k === "modified")).toBe(true);
    await shot(page, "every-tenth");
  });

  for (const [mode, opts] of modes.slice(0, 3))
    test(`every line edited: one 10,000-line block (${mode})`, async ({ workbench: page }) => {
      const path = "big/rewrite.ts";
      const ms = await openCase(page, path, opts);
      test.info().annotations.push({ type: "open", description: `${ms} ms` });
      expect(ms, "time to open").toBeLessThan(8_000);
      await expectCount(page, path, 1);
      await scrollToEnd(page);
      const { b } = await rendered(page);
      if (opts.mode === "unified") expect(b.lines.every((k) => k === "inserted")).toBe(true);
      else {
        expect(b.lines.length).toBeGreaterThan(10);
        expect(b.lines.every((k) => k === "modified")).toBe(true);
        expect(b.words).toContainEqual(["let", "modified"]);
      }
      await shot(page, `rewrite-${mode.replace(" ", "-")}`);
    });
});

test.describe("soft wrapping", () => {
  for (const [mode, opts] of [
    ["split", { alignChanges: false }],
    ["aligned", { alignChanges: true }],
    ["unified", { mode: "unified" }],
  ] as [string, Opts][]) {
    test(`toggles in place, retains the visible line and routes the editor action (${mode})`, async ({
      workbench: page,
    }) => {
      await openCase(page, "src/soft-wrap.ts", { ...opts, softWrap: "no-wrap" });
      const editors = page.locator(".cm-editor.cm-merge-a, .cm-editor.cm-merge-b");
      const count = mode === "unified" ? 1 : 2;
      await expect(editors).toHaveCount(count);
      await editors.evaluateAll((eds) => {
        for (const ed of eds) (ed as HTMLElement).dataset.wrapIdentity = "original";
      });
      const right = page.locator(".cm-editor.cm-merge-b");
      await right.evaluate(async (ed) => {
        const path = "/node_modules/.vite/deps/@codemirror_view.js";
        const { EditorView } = await import(/* @vite-ignore */ path);
        const view = EditorView.findFromDOM(ed)!;
        const pos = view.state.doc.line(125).from;
        view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
        view.focus();
      });
      const topLine = () =>
        right.evaluate(async (ed) => {
          const path = "/node_modules/.vite/deps/@codemirror_view.js";
          const { EditorView } = await import(/* @vite-ignore */ path);
          const v = EditorView.findFromDOM(ed)!;
          const outer = ed.closest<HTMLElement>(".cm-mergeView");
          const top = Math.max(v.scrollDOM.getBoundingClientRect().top, outer?.getBoundingClientRect().top ?? 0);
          return v.state.doc.lineAt(v.lineBlockAtHeight(Math.max(0, top - v.documentTop)).from).number;
        });
      await expect.poll(topLine).toBeGreaterThan(80);
      const before = await topLine();
      await toolbar(page).getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("menuitem", { name: "Soft-Wrap", exact: true }).click();
      await expect(page.getByRole("menuitemcheckbox", { name: "Don't Wrap", exact: true })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      const checkbox = page.getByRole("menuitemcheckbox", { name: "Wrap", exact: true });
      await expect(checkbox).toHaveAttribute("aria-checked", "false");
      await checkbox.click();
      await expect(page.locator(".cm-lineWrapping")).toHaveCount(count);
      await expect.poll(async () => Math.abs((await topLine()) - before)).toBeLessThanOrEqual(3);
      await expect(page.locator('[data-wrap-identity="original"]')).toHaveCount(count);
      await right.evaluate(async (ed) => {
        const path = "/node_modules/.vite/deps/@codemirror_view.js";
        const { EditorView } = await import(/* @vite-ignore */ path);
        const v = EditorView.findFromDOM(ed)!;
        if (v.state.doc.lineAt(v.state.selection.main.head).number !== 125) throw new Error("Selection lost");
        v.dispatch({ effects: EditorView.scrollIntoView(0, { y: "start" }) });
      });
      const first = right.locator(".cm-content > .cm-line").first();
      await expect.poll(() => first.evaluate((line) => line.getBoundingClientRect().height)).toBeGreaterThan(100);
      // Line-number backgrounds cover the entire wrapped logical line.
      if (mode !== "unified") {
        await expect
          .poll(() =>
            right.evaluate((ed) =>
              Math.abs(
                ed.querySelector(".cm-content > .cm-line")!.getBoundingClientRect().height -
                  ed.querySelector(".cm-lineNumbers .cm-diffGutter-modified")!.getBoundingClientRect().height,
              ),
            ),
          )
          .toBeLessThan(2);
        if (mode === "aligned") {
          await expect
            .poll(async () => {
              const tops = await editors.evaluateAll(async (eds) => {
                const path = "/node_modules/.vite/deps/@codemirror_view.js";
                const { EditorView } = await import(/* @vite-ignore */ path);
                return eds.map((ed) => {
                  const view = EditorView.findFromDOM(ed)!;
                  return view.documentTop + view.lineBlockAt(view.state.doc.line(2).from).bottom;
                });
              });
              return Math.abs(tops[0]! - tops[1]!);
            })
            .toBeLessThan(2);
        } else {
          const path = await page.locator(".cm-diffDivider svg path").first().getAttribute("d");
          expect(path).toBeTruthy();
          expect(path).not.toMatch(/NaN|Infinity/);
        }
      } else {
        await expect
          .poll(() =>
            right
              .locator(".cm-diffChunkRows-deleted > .cm-diffChunkRow")
              .first()
              .evaluate((line) => line.getBoundingClientRect().height),
          )
          .toBeGreaterThan(100);
      }
      // The standard action toggles both panes, whether the read-only left or right is focused.
      for (let i = 0; i < count; i++) {
        await editors.nth(i).locator(".cm-content").focus();
        await page.evaluate(async () => {
          const path = "/src/platform/actions.ts";
          const { executeAction, isActionEnabled, useActions } = await import(/* @vite-ignore */ path);
          if (!isActionEnabled(useActions.getState().actions.get("editor.toggleSoftWrap")!))
            throw new Error("Soft-Wrap action disabled");
          if (document.activeElement?.closest(".cm-merge-a")) {
            const path = "/src/ui/index.ts";
            const { showContextMenu } = await import(/* @vite-ignore */ path);
            showContextMenu({ x: 100, y: 100 }, [{ kind: "action", action: "editor.toggleSoftWrap" }]);
          } else await executeAction("editor.toggleSoftWrap");
        });
        if (count === 2 && i === 0) {
          const action = page.getByRole("menuitemcheckbox", { name: "Soft-Wrap", exact: true });
          await expect(action).toBeEnabled();
          await expect(action).toHaveAttribute("aria-checked", "true");
          await action.click();
        }
        await expect(page.locator(".cm-lineWrapping")).toHaveCount(i % 2 === 0 ? 0 : count);
      }
      const persisted = await page.evaluate(
        () => JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!).softWrap,
      );
      expect(persisted).toBe(count === 2 ? "wrap" : "no-wrap");
    });
  }
});

test("each side of the diff has its own find bar over its pane", async ({ workbench: page }) => {
  await openCase(page, "src/options.ts");
  const bar = (side: string) => page.locator(`[data-side="${side}"]`).getByRole("search");
  const marks = (side: string) => page.locator(`.cm-merge-${side} .cm-openidea-findMatch`);
  const find = async (side: string, text: string) => {
    await page.locator(`.cm-merge-${side} .cm-content`).focus();
    await page.keyboard.press("Meta+f");
    await bar(side).getByRole("textbox", { name: "Find", exact: true }).fill(text);
    await expect(marks(side).first()).toBeVisible();
  };
  await find("a", "boolean");
  await find("b", "mode");
  await expect(bar("a").getByRole("textbox", { name: "Find", exact: true })).toHaveValue("boolean");
  await expect(marks("a").first()).toHaveText("boolean");
  await expect(marks("b").first()).toHaveText("mode");
  for (const side of ["a", "b"]) {
    const box = (await bar(side).boundingBox())!;
    const pane = (await page.locator(`.cm-merge-${side}`).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(pane.x - 2);
    expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width + 40);
  }
  await page.screenshot({ path: test.info().outputPath("find-both-sides.png") });
  // Closing one leaves the other where it is.
  await bar("a").getByRole("textbox", { name: "Find", exact: true }).press("Escape");
  await expect(bar("a")).toHaveCount(0);
  await expect(marks("a")).toHaveCount(0);
  await expect(bar("b").getByRole("textbox", { name: "Find", exact: true })).toHaveValue("mode");
  await shot(page, "find-right-side");
});
