import { expect, test, type Locator, type Page } from "@playwright/test";

// Fixture rows: project 0, src 1, main 2, java 3, pkg 4, File0..File39 5..44, test 45, t0..t39 46..85, z_ 86.
const ROW = 24;
const PAD = 4;
const rowTop = (index: number) => PAD + index * ROW;

async function open(page: Page, search = "") {
  await page.goto(`/e2e/treeSticky.html${search}`);
  const tree = page.getByRole("tree", { name: "Sticky fixture" });
  const first = search.includes("deep") ? "d0" : "project";
  await expect(realRow(tree, first)).toBeVisible();
  expect((await realRow(tree, first).boundingBox())?.height).toBe(ROW);
  return tree;
}
const realRow = (tree: Locator, key: string) => tree.locator(`[role=treeitem][data-tree-key="${key}"]`);
const stickyRow = (tree: Locator, label: string) =>
  tree.locator("[data-sticky]").filter({ hasText: new RegExp(`^${label}$`) });
const stickyLabels = (tree: Locator) => tree.locator("[data-sticky]").allTextContents();
const scrollTop = (tree: Locator) => tree.evaluate((node) => node.scrollTop);
const nextFrames = (tree: Locator) =>
  tree.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))),
  );
/**
 * Scrolls the tree and waits for the stack's frame.
 */
async function scrollTo(tree: Locator, offset: number) {
  await tree.evaluate((node, value) => {
    node.scrollTop = value;
  }, offset);
  await nextFrames(tree);
}
/**
 * The tree's `scrollTop` on each of the next `count` frames.
 */
const scrollTopPerFrame = (tree: Locator, count: number) =>
  tree.evaluate(
    (node, frames) =>
      new Promise<number[]>((resolve) => {
        const samples: number[] = [];
        const sample = () => {
          samples.push(node.scrollTop);
          if (samples.length < frames) {
            requestAnimationFrame(sample);
          } else {
            resolve(samples);
          }
        };
        requestAnimationFrame(sample);
      }),
    count,
  );
/**
 * Expects the scroll to have settled with the real row of `key` in full view, below the stack.
 */
async function expectSettledBelowStack(tree: Locator, key: string) {
  await nextFrames(tree);
  const samples = await scrollTopPerFrame(tree, 10);
  expect(new Set(samples), `scrollTop per frame: ${samples.join(", ")}`).toEqual(new Set([samples[0]]));
  const { rowTop, rowBottom, stackHeight, viewportHeight } = await realRow(tree, key).evaluate((row) => {
    const scroller = row.closest<HTMLElement>("[role=tree]")!;
    const stack = scroller.querySelector("[data-tree-sticky-stack]");
    const top = scroller.getBoundingClientRect().top + scroller.clientTop;
    const box = row.getBoundingClientRect();
    return {
      rowTop: box.top - top,
      rowBottom: box.bottom - top,
      stackHeight: stack?.getBoundingClientRect().height ?? 0,
      viewportHeight: scroller.clientHeight,
    };
  });
  expect(rowTop).toBeGreaterThanOrEqual(stackHeight - 0.5);
  expect(rowBottom).toBeLessThanOrEqual(viewportHeight + 0.5);
}
async function centre(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("not visible");
  }
  // Rows are as wide as the content: stay inside the 240px pane, right of the chevrons.
  return { x: box.x + Math.min(box.width / 2, 150), y: box.y + box.height / 2 };
}

test("push-up: the last sticky row slides up under the next sibling", async ({ page }) => {
  const tree = await open(page);
  // Five rows are pinned while File39 sits in the last slot; `test` pushes `pkg` out.
  for (const into of [1, ROW / 2, ROW - 1]) {
    await scrollTo(tree, rowTop(44) - 4 * ROW + into);
    const labels = await stickyLabels(tree);
    expect(labels.at(-1)).toBe("pkg");
    const treeTop = (await tree.boundingBox())!.y;
    const testTop = (await realRow(tree, "test").boundingBox())!.y;
    const lastBottom = await tree
      .locator("[data-sticky]")
      .last()
      .evaluate((row) => row.getBoundingClientRect().bottom);
    expect(testTop - treeTop).toBeGreaterThanOrEqual(0);
    expect(testTop - treeTop).toBeLessThanOrEqual(labels.length * ROW);
    expect(Math.abs(lastBottom - testTop)).toBeLessThanOrEqual(1);
  }
});

test("click unsticks the row under the pointer", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, rowTop(20));
  expect(await stickyLabels(tree)).toEqual(["project", "src", "main", "java", "pkg"]);
  const point = await centre(stickyRow(tree, "java"));
  await page.mouse.click(point.x, point.y);
  const java = realRow(tree, "java");
  await expect(java).toHaveAttribute("aria-selected", "true");
  await expect(java).toHaveAttribute("aria-expanded", "true");
  expect(Math.abs((await centre(java)).y - point.y)).toBeLessThanOrEqual(1);
  await expect(tree).toBeFocused();
});

test("shift-click on a sticky row extends the selection", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, rowTop(20));
  await realRow(tree, "File20").click();
  const point = await centre(stickyRow(tree, "pkg"));
  await page.keyboard.down("Shift");
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up("Shift");
  for (const key of ["pkg", "File0", "File6"]) {
    await expect(realRow(tree, key)).toHaveAttribute("aria-selected", "true");
  }
  await expect(realRow(tree, "java")).toHaveAttribute("aria-selected", "false");
});

test("double-click on a sticky row reaches the real row", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, rowTop(20));
  const point = await centre(stickyRow(tree, "java"));
  // A person's second click comes after the frame that unsticks the row; Playwright's `dblclick` sends both presses
  // within one frame.
  await page.mouse.click(point.x, point.y);
  await nextFrames(tree);
  await page.mouse.click(point.x, point.y, { clickCount: 2 });
  await expect(realRow(tree, "java")).toHaveAttribute("aria-expanded", "false");
});

test("double-click on a sticky row that lands below the pointer activates that row", async ({ page }) => {
  // d0 > ... > d9 is deeper than the five rows the stack holds: d3 cannot unstick under the pointer.
  const tree = await open(page, "?deep");
  await scrollTo(tree, rowTop(2));
  expect(await stickyLabels(tree)).toEqual(["d1", "d2", "d3", "d4", "d5"]);
  const point = await centre(stickyRow(tree, "d3"));
  await page.mouse.click(point.x, point.y);
  await nextFrames(tree);
  const d3 = realRow(tree, "d3");
  await expect(d3).toHaveAttribute("aria-selected", "true");
  // d3 landed one row below the pointer, which is now over its parent's real row.
  expect((await centre(d3)).y - point.y).toBeGreaterThanOrEqual(ROW - 1);
  expect(Math.abs((await centre(realRow(tree, "d2"))).y - point.y)).toBeLessThanOrEqual(1);
  // The second press of a person's double-click. `click` with `clickCount: 2` would press once more with a count of 1
  // first, a new click on d2 that the browser never sends in a double-click.
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await expect(realRow(tree, "d2")).toHaveAttribute("aria-expanded", "true");
  await expect(d3).toHaveAttribute("aria-expanded", "false");
  await expect(d3).toHaveAttribute("aria-selected", "true");
});

test("chevron collapse keeps the folder under the pointer", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, rowTop(20));
  const point = await centre(stickyRow(tree, "pkg").locator("[data-tree-toggle]"));
  await page.mouse.click(point.x, point.y);
  const pkg = realRow(tree, "pkg");
  await expect(pkg).toHaveAttribute("aria-expanded", "false");
  expect(Math.abs((await centre(pkg)).y - point.y)).toBeLessThanOrEqual(1);
});

test("context menu selects without scrolling", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, rowTop(20));
  const before = await scrollTop(tree);
  const point = await centre(stickyRow(tree, "main"));
  await page.mouse.click(point.x, point.y, { button: "right" });
  await expect(page.getByTestId("menu")).toHaveText("main");
  await nextFrames(tree);
  expect(await scrollTop(tree)).toBe(before);
  await scrollTo(tree, 0);
  await expect(realRow(tree, "main")).toHaveAttribute("aria-selected", "true");
});

test("ArrowLeft onto a sticky parent settles with the parent below the stack", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, rowTop(20));
  const lead = await centre(realRow(tree, "File22"));
  await page.mouse.click(lead.x, lead.y);
  await page.keyboard.press("ArrowLeft");
  await expect(realRow(tree, "pkg")).toHaveAttribute("aria-selected", "true");
  await expectSettledBelowStack(tree, "pkg");
});

test("ArrowUp onto a folder's first child settles with the child below the stack", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, 1100);
  const lead = await centre(realRow(tree, "t2"));
  await page.mouse.click(lead.x, lead.y);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(realRow(tree, "t0")).toHaveAttribute("aria-selected", "true");
  await expectSettledBelowStack(tree, "t0");
});

test("PageUp onto a row under the stack settles with the row below the stack", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, 1100);
  const lead = await centre(realRow(tree, "t9"));
  await page.mouse.click(lead.x, lead.y);
  // A page is floor((300 - 48) / 24) - 1 = 9 rows: t0, under the `project` and `test` rows.
  await page.keyboard.press("PageUp");
  await expect(realRow(tree, "t0")).toHaveAttribute("aria-selected", "true");
  await expectSettledBelowStack(tree, "t0");
});

test("scrolling a sticky row's real row into view puts it below the stack", async ({ page }) => {
  // The Project view does this for an inline rename started from a sticky folder's context menu.
  const tree = await open(page);
  await scrollTo(tree, rowTop(20));
  const point = await centre(stickyRow(tree, "java"));
  await page.mouse.click(point.x, point.y, { button: "right" });
  await expect(page.getByTestId("menu")).toHaveText("java");
  await page.getByRole("button", { name: "Scroll menu row into view" }).click();
  await expectSettledBelowStack(tree, "java");
});

test("reveal centres a row the stack covers", async ({ page }) => {
  const tree = await open(page);
  const point = await centre(realRow(tree, "File3"));
  await page.mouse.click(point.x, point.y, { button: "right" });
  await expect(page.getByTestId("menu")).toHaveText("File3");
  // File3 (row 8) sits under the five-row stack.
  await scrollTo(tree, rowTop(8) - 60);
  await page.getByRole("button", { name: "Reveal menu row" }).click();
  await expectSettledBelowStack(tree, "File3");
  const viewportHeight = await tree.evaluate((node) => node.clientHeight);
  expect(await scrollTop(tree)).toBe(rowTop(8) - Math.round((viewportHeight - ROW) / 2));
});

test("horizontal scroll moves the stack with the content", async ({ page }) => {
  const tree = await open(page);
  const chevronX = async (row: Locator) => (await row.locator("[data-tree-toggle]").boundingBox())!.x;
  const realX = await chevronX(realRow(tree, "pkg"));
  // Mount the widest row once so the content is wider than the pane.
  await scrollTo(tree, 1e6);
  await expect(realRow(tree, "wide")).toBeVisible();
  await expect.poll(() => tree.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await scrollTo(tree, rowTop(20));
  const sticky = stickyRow(tree, "pkg");
  expect(await chevronX(sticky)).toBe(realX);
  const point = await centre(sticky);
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(200, 0);
  await expect.poll(() => tree.evaluate((node) => node.scrollLeft)).toBe(200);
  expect(await chevronX(sticky)).toBe(realX - 200);
});

test("the cap keeps the innermost folders", async ({ page }) => {
  const tree = await open(page, "?max=2");
  await scrollTo(tree, rowTop(20));
  expect(await stickyLabels(tree)).toEqual(["java", "pkg"]);
});

test("filter mode pins the ancestors of the top filtered row", async ({ page }) => {
  const tree = await open(page);
  await tree.focus();
  await page.keyboard.type("File3");
  // project, src, main, java, pkg, File3, File13, File23, File30..File39.
  await expect(tree.getByRole("treeitem")).toHaveCount(18);
  await expect(realRow(tree, "test")).toHaveCount(0);
  await scrollTo(tree, 1e6);
  expect(await scrollTop(tree)).toBe(18 * ROW + 2 * PAD - 300);
  expect(await stickyLabels(tree)).toEqual(["project", "src", "main", "java", "pkg"]);
});

test("a hidden pane keeps its stack", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, rowTop(20) + 7);
  const labels = await stickyLabels(tree);
  const offset = await scrollTop(tree);
  expect(labels).toHaveLength(5);
  const toggle = page.getByRole("button", { name: "Toggle visibility" });
  await toggle.click();
  await expect(tree).toBeHidden();
  await toggle.click();
  await expect(tree).toBeVisible();
  expect(await scrollTop(tree)).toBe(offset);
  expect(await stickyLabels(tree)).toEqual(labels);
});

test("turning the setting off removes the stack", async ({ page }) => {
  const tree = await open(page);
  await scrollTo(tree, rowTop(20));
  await expect(tree.locator("[data-tree-sticky]")).toHaveCount(1);
  await page.getByRole("button", { name: "Disable sticky" }).click();
  await expect(tree.locator("[data-tree-sticky]")).toHaveCount(0);
});
