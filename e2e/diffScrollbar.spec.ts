/**
 * The horizontal scrollbar of a diff pane: with wrapping off and lines wider
 * than the pane, it must sit at the pane's bottom edge — reachable without
 * scrolling the diff content to its end — in every viewer mode.
 */
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { readSides, tempDiffRepo } from "./diffRepo";
import { expect, test } from "./fixtures";

// The scrollbars take their strip of the panes, as in the app.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

let repo = "";
test.beforeAll(() => {
  repo = tempDiffRepo();
});
test.afterAll(() => rmSync(dirname(repo), { recursive: true, force: true }));

for (const [name, options] of [
  ["side-by-side without alignment", { mode: "split", alignChanges: false }],
  ["side-by-side aligned", { mode: "split", alignChanges: true }],
  ["unified", { mode: "unified", alignChanges: false }],
] as const) {
  test(`the horizontal scrollbar spans the pane viewport (${name})`, async ({ workbench: page }) => {
    const path = "src/soft-wrap.ts";
    const { left, right } = readSides(repo, path);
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
      {
        path,
        left,
        right,
        options: {
          ...options,
          ignore: "none",
          highlight: "words",
          collapse: true,
          syncScroll: true,
          softWrap: false,
        },
      },
    );
    const geometry = await page
      .locator(".cm-editor.cm-merge-b")
      .first()
      .evaluate((ed) => {
        const scroller = ed.querySelector<HTMLElement>(".cm-scroller")!;
        const host = (ed.closest(".cm-mergeView") ?? ed).parentElement!;
        return {
          wide: scroller.scrollWidth,
          clientW: scroller.clientWidth,
          scrollerBottom: scroller.getBoundingClientRect().bottom,
          viewportBottom: host.getBoundingClientRect().bottom,
        };
      });
    // The lines are far wider than the pane: there is something to scroll.
    expect(geometry.wide).toBeGreaterThan(geometry.clientW + 1_000);
    // The scroller spans the pane's viewport, so its horizontal scrollbar is at
    // the bottom edge instead of the content's end.
    expect(geometry.scrollerBottom).toBeCloseTo(geometry.viewportBottom, 0);
  });
}

for (const mode of ["split", "unified"] as const) {
  test(`the end of the longest line clears the overview lane at the full horizontal scroll (${mode})`, async ({
    workbench: page,
  }) => {
    const line = (word: string) => `// ${"lorem ipsum dolor sit amet ".repeat(12)}${word} line end`;
    await page.evaluate(
      async ({ left, right, mode }) => {
        localStorage.setItem(
          "openidea.vcs.diffOptions",
          JSON.stringify({ mode, alignChanges: false, collapse: false, softWrap: false }),
        );
        const actions = "/src/platform/actions.ts";
        const { executeAction } = await import(/* @vite-ignore */ actions);
        await executeAction("diff.compareTexts", {
          path: "src/long.ts",
          title: "src/long.ts",
          left: { text: left, label: "HEAD" },
          right: { text: right, label: "Working tree" },
        });
      },
      // The old line is the longest: in the unified view it decides the width as a deleted chunk.
      { left: `a\n${line("old old old")}\nb\n`, right: `a\n${line("new")}\nb\n`, mode },
    );
    const editor = page.locator(".cm-editor.cm-merge-b").first();
    await expect(editor).toContainText("new line end");
    // How far the end of the longest line reaches past the lane's left edge, scrolled fully right.
    const overlap = () =>
      editor.evaluate((ed) => {
        const scroller = ed.querySelector<HTMLElement>(".cm-scroller")!;
        scroller.scrollLeft = scroller.scrollWidth;
        const lane = ed.querySelector(".cm-openidea-overview")!.getBoundingClientRect();
        const ends = [...ed.querySelectorAll(".cm-line, .cm-diffChunkRows-deleted > .cm-diffChunkRow")]
          .filter((l) => l.textContent?.endsWith("line end"))
          .map((l) => {
            const range = document.createRange();
            range.selectNodeContents(l);
            return range.getBoundingClientRect().right;
          });
        return Math.max(...ends) - lane.left;
      });
    await expect.poll(overlap).toBeLessThanOrEqual(0);
  });
}

for (const alignChanges of [false, true]) {
  test(`the left pane's overview lane stays clear of its text, line numbers and Revert arrows (alignChanges: ${alignChanges})`, async ({
    workbench: page,
  }) => {
    await page.evaluate(async (alignChanges) => {
      localStorage.setItem(
        "openidea.vcs.diffOptions",
        JSON.stringify({ mode: "split", alignChanges, collapse: false, softWrap: false }),
      );
      const inputs = "/src/features/vcs/diffInput.ts";
      const { openDiff } = await import(/* @vite-ignore */ inputs);
      const rows = Array.from({ length: 120 }, (_, i) => `const value${i} = "${"inventory ".repeat(20)}";`);
      // Changed lines all the way down: one of them crosses the bottom edge of the panes.
      const changed = rows.map((row, i) => (i % 2 ? row.replace("value", "total") : row));
      await openDiff({
        path: "src/inventory.ts",
        left: { type: "text", text: rows.join("\n"), label: "HEAD" },
        right: { type: "text", text: changed.join("\n"), label: "Your version", editable: true },
      });
    }, alignChanges);
    const pane = page.locator(".cm-editor.cm-merge-a").first();
    await expect(pane.locator(".cm-openidea-overviewMark").first()).toBeAttached();
    for (const scrollLeft of [0, 400]) {
      const geometry = () =>
        pane.evaluate((ed, left) => {
          const scroller = ed.querySelector<HTMLElement>(".cm-scroller")!;
          scroller.scrollLeft = left;
          const lane = ed.querySelector(".cm-openidea-overview")!.getBoundingClientRect();
          return {
            scrolled: scroller.scrollLeft,
            laneOverPane: Math.max(0, lane.right - scroller.getBoundingClientRect().left),
            // Text scrolled under the gutters would show again in a gap right of them.
            gapAfterGutters:
              ed.getBoundingClientRect().right - ed.querySelector(".cm-gutters-after")!.getBoundingClientRect().right,
          };
        }, scrollLeft);
      await expect.poll(geometry).toEqual({ scrolled: scrollLeft, laneOverPane: 0, gapAfterGutters: 0 });
    }
    if (alignChanges) return;
    // The bands between the panes end with the text, above the scrollbars.
    const bands = () =>
      pane.evaluate((ed) => {
        const scroller = ed.querySelector<HTMLElement>(".cm-scroller")!;
        const svg = ed.closest(".cm-mergeView")!.querySelector(".cm-diffDivider > svg")!;
        return {
          scrollbar: scroller.offsetHeight > scroller.clientHeight,
          below: svg.getBoundingClientRect().bottom - (scroller.getBoundingClientRect().top + scroller.clientHeight),
        };
      });
    await expect.poll(bands).toEqual({ scrollbar: true, below: 0 });
  });
}
