import { expect, stubDesktop, test } from "./fixtures";

test.beforeEach(async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const count = 3000;
    const id = (i: number) => i.toString(16).padStart(40, "0");
    const commits = Array.from({ length: count }, (_, i) => ({
      id: id(i),
      shortId: id(i).slice(-8),
      parents: i + 18 < count ? [id(i + 18)] : [],
      refs: i === 0 ? ["HEAD", "main"] : [],
      author: "Author",
      email: "author@example.com",
      timeMs: count - i,
      summary: `Commit ${i}`,
      message: `Commit ${i}`,
    }));
    const h = window.__ipc.handlers;
    h.vcs_log = ({ query }) => {
      const { skip, limit, range } = query as {
        skip: number;
        limit: number;
        range?: string;
      };
      return range ? [] : commits.slice(skip, limit ? skip + limit : undefined);
    };
    h.vcs_log_refs = () => ({});
    h.vcs_branches = () => [];
    h.vcs_branch_info = () => ({
      head: "main",
      headCommit: id(0),
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    h.vcs_config_get = () => null;
    h.vcs_commit_files = () => [];
    h.vcs_log_details_batch = ({ revisions }) =>
      (revisions as string[]).map((revision) => ({
        // Commit 2 carries a message longer than its tooltip.
        message:
          parseInt(revision, 16) === 2
            ? `Commit 2\n\n${Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join("\n")}`
            : `Commit ${parseInt(revision, 16)}`,
        containingBranches: [],
        signature: "N",
        signer: "",
        key: "",
        fingerprint: "",
      }));
    const storeModule = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storeModule);
    useVcs.setState({
      available: true,
      root,
      repo: root,
      roots: [root],
      branchesLoaded: true,
    });
    const contextModule = "/src/platform/context.ts";
    const { setContext } = await import(/* @vite-ignore */ contextModule);
    setContext("vcsAvailable", true);
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("vcs.showLog");
  });
  const list = page.getByRole("listbox", { name: "Commits" });
  await expect(list.getByRole("option").first()).toBeVisible();
  await page.evaluate(async () => {
    const module = "/src/features/vcs/logStore.ts";
    const { useGitLog, loadMore } = await import(/* @vite-ignore */ module);
    while (!useGitLog.getState().done) await loadMore();
  });
});

test("keeps the last Log mounted and prevents focus while another Git tab is shown", async ({ workbench: page }) => {
  const list = page.locator('[data-git-log] [role="listbox"]');
  const original = await list.elementHandle();
  await page.getByRole("tab", { name: "Console", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Console", exact: true })).toHaveAttribute("aria-selected", "true");
  expect(await list.evaluate((element, previous) => element === previous, original)).toBe(true);

  expect(
    await list.evaluate((element) => {
      // WebKit briefly paints a parked log while clearing its text selection.
      const host = element.closest("[data-git-log]")!.parentElement!;
      host.setAttribute("data-selection", "");
      try {
        element.focus();
        return host.contains(document.activeElement);
      } finally {
        host.removeAttribute("data-selection");
      }
    }),
  ).toBe(false);

  await page.getByRole("tab", { name: "Worktrees", exact: true }).click();
  await page.getByRole("tab", { name: "Log", exact: true }).click();
  await expect(page.getByRole("listbox", { name: "Commits" })).toBeVisible();
  expect(await list.evaluate((element, previous) => element === previous, original)).toBe(true);
  await list.focus();
  await expect(list).toBeFocused();
});

test("fits a wide graph and saved columns without horizontal scrolling", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const module = "/src/features/vcs/logOptions.ts";
    const { useLogOptions } = await import(/* @vite-ignore */ module);
    useLogOptions.setState({
      showColumnHeaders: true,
      showHash: true,
      showSignature: true,
      columnWidths: { author: 400, date: 240 },
    });
  });
  const list = page.getByRole("listbox", { name: "Commits" });
  await expect(list.getByRole("separator", { name: "Resize Date column" })).toBeVisible();

  for (const width of [1400, 620, 400]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(() =>
        list.evaluate((element) => {
          const header = [...element.querySelectorAll("[data-log-column]")];
          const row = [...element.querySelector('[role="option"]')!.children];
          const right = element.getBoundingClientRect().right;
          return {
            fits: element.scrollWidth === element.clientWidth,
            aligned: header.every((cell, i) => {
              const heading = cell.getBoundingClientRect();
              const data = row[i]!.getBoundingClientRect();
              return heading.width > 0 && heading.right <= right && Math.abs(heading.right - data.right) < 1;
            }),
          };
        }),
      )
      .toEqual({ fits: true, aligned: true });
  }

  await list.hover();
  await page.mouse.wheel(450, 450);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await list.evaluate((element) => element.scrollLeft)).toBe(0);
});

test("keeps the column header opaque while hovered over scrolled commits", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const module = "/src/features/vcs/logOptions.ts";
    const { useLogOptions } = await import(/* @vite-ignore */ module);
    useLogOptions.setState({ showColumnHeaders: true });
  });
  const list = page.getByRole("listbox", { name: "Commits" });
  const cell = list.locator('[data-log-column="author"]');
  const header = cell.locator("..");
  const background = () => header.evaluate((element) => getComputedStyle(element).backgroundColor);
  const resting = await background();
  expect(resting).toMatch(/^rgb\(/);
  await list.evaluate((element) => {
    element.scrollTop = 45;
  });
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(45);
  await cell.hover();
  await expect.poll(() => header.evaluate((element) => element.matches(":hover"))).toBe(true);
  expect(await background()).toBe(resting);
});

test("keeps expanded ref names visible when a long commit subject competes for space", async ({ workbench: page }) => {
  const branch = "origin/feature/workspace-settings";
  const tag = "v2.1";
  const summary = "Keep workspace settings and commit references visible ".repeat(4).trim();
  await page.evaluate(
    async ({ summary, branch, tag }) => {
      const log = "/src/features/vcs/logStore.ts";
      const options = "/src/features/vcs/logOptions.ts";
      const { useGitLog } = await import(/* @vite-ignore */ log);
      const { useLogOptions } = await import(/* @vite-ignore */ options);
      useLogOptions.setState({ tagNames: true, compactRefs: false });
      const [first, ...rest] = useGitLog.getState().commits;
      useGitLog.setState({ commits: [{ ...first, summary, refs: [branch, `tag: ${tag}`] }, ...rest] });
    },
    { summary, branch, tag },
  );

  const list = page.getByRole("listbox", { name: "Commits" });
  const row = list.getByRole("option").first();
  const branchLabel = row.getByText(branch, { exact: true });
  const tagLabel = row.getByText(tag, { exact: true });
  await expect(branchLabel).toBeVisible();
  for (const label of [branchLabel, tagLabel]) {
    await expect.poll(() => label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  const subject = row.getByText(summary, { exact: true });
  expect(await subject.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

  await page.setViewportSize({ width: 620, height: 900 });
  await expect(branchLabel).toHaveCSS("text-overflow", "ellipsis");
  await expect.poll(() => branchLabel.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await list.evaluate((el) => el.scrollWidth)).toBe(await list.evaluate((el) => el.clientWidth));
});

test("keeps a wide Git graph filled during scrollbar drags and its edges interactive afterwards", async ({
  workbench: page,
}) => {
  const list = page.getByRole("listbox", { name: "Commits" });
  const box = (await list.boundingBox())!;
  const x = box.x + box.width - 5;
  await page.mouse.move(x, box.y + 8);
  await page.mouse.down();
  try {
    for (const fraction of [0.2, 0.7, 0.4, 0.85, 0.3]) {
      await page.mouse.move(x, box.y + box.height * fraction, { steps: 8 });
      expect(
        await list.evaluate((element) => {
          const top = element.scrollTop;
          const positions = [...element.querySelectorAll<HTMLElement>('[role="option"]')].map((row) => row.offsetTop);
          return {
            scrolling: top > 0,
            covered: Math.min(...positions) <= top && Math.max(...positions) + 26 >= top + element.clientHeight,
          };
        }),
      ).toEqual({ scrolling: true, covered: true });
    }
  } finally {
    await page.mouse.up();
  }

  const index = await list.evaluate((element) => Math.ceil(element.scrollTop / 26));
  const row = list.locator(`[id="commit-log-${index}"]`);
  await row.click();
  await expect(row).toHaveAttribute("aria-selected", "true");
  await list.press("ArrowDown");
  await expect(list.locator(`[id="commit-log-${index + 1}"]`)).toHaveAttribute("aria-selected", "true");
  // Rows drawn mid-drag get their edge hit targets back once scrolling stops.
  await expect(row.getByRole("button", { name: "Collapse this fragment" }).first()).toBeAttached();
});

for (const delta of [26, 780]) {
  test(`keeps hover feedback quiet under a stationary pointer while wheel-scrolling ${delta}px`, async ({
    workbench: page,
  }) => {
    const list = page.getByRole("listbox", { name: "Commits" });
    const row = list.getByRole("option").nth(3);
    const node = row.locator('svg[aria-label="Commit graph"] > g');
    await node.hover();
    const hoverBackground = await row.evaluate((element) => getComputedStyle(element).backgroundColor);
    const highlighted = list.locator('svg circle[r="6"], svg path[stroke-width="2.8"]');
    await expect(highlighted.first()).toBeAttached();
    const box = (await node.boundingBox())!;
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const frames: { graph: number; row: boolean }[] = [];
    for (let i = 0; i < 18; i++) {
      await page.mouse.wheel(0, delta);
      await page.waitForTimeout(25);
      frames.push(
        await list.evaluate(
          (element, { point, hoverBackground }) => {
            const hovered = document.elementFromPoint(point.x, point.y)?.closest('[role="option"]');
            return {
              graph: element.querySelectorAll('svg circle[r="6"], svg path[stroke-width="2.8"]').length,
              row: !!hovered && getComputedStyle(hovered).backgroundColor === hoverBackground,
            };
          },
          { point, hoverBackground },
        ),
      );
    }
    expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(200);
    expect(
      frames.filter((frame) => frame.graph > 0),
      "graph highlights during scrolling",
    ).toEqual([]);
    expect(
      frames.filter((frame) => frame.row),
      "row hover backgrounds during scrolling",
    ).toEqual([]);

    await page.waitForTimeout(200);
    await expect(highlighted).toHaveCount(0);
    expect(
      await page.evaluate(
        ({ point, hoverBackground }) => {
          const row = document.elementFromPoint(point.x, point.y)?.closest('[role="option"]');
          return row && getComputedStyle(row).backgroundColor === hoverBackground;
        },
        { point, hoverBackground },
      ),
      "a stationary pointer does not reactivate hover after the scroll idle delay",
    ).toBe(false);

    // A click still selects a commit before the scroll idle delay has elapsed.
    await page.mouse.wheel(0, delta);
    await page.waitForTimeout(25);
    const listBox = (await list.boundingBox())!;
    await page.mouse.click(listBox.x + listBox.width - 100, point.y);
    await expect(list.getByRole("option", { selected: true })).toHaveCount(1);

    await page.waitForTimeout(200);
    const visibleIndex = await list.evaluate((element) => Math.ceil(element.scrollTop / 26) + 2);
    const visibleRow = list.locator(`[id="commit-log-${visibleIndex}"]`);
    await visibleRow.locator('svg[aria-label="Commit graph"] > g').hover();
    await expect(highlighted.first()).toBeAttached();
    await expect(visibleRow).toHaveCSS("background-color", hoverBackground);
  });
}

test("keeps recycled commit tooltips closed until the pointer moves after fast scrolling", async ({
  workbench: page,
}) => {
  const list = page.getByRole("listbox", { name: "Commits" });
  await list.getByText("Commit 3", { exact: true }).hover();
  for (let i = 0; i < 18; i++) {
    await page.mouse.wheel(0, 780);
    await page.waitForTimeout(25);
  }
  await page.waitForTimeout(1000);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  const index = await list.evaluate((element) => Math.ceil(element.scrollTop / 26) + 2);
  await list.getByText(`Commit ${index}`, { exact: true }).hover();
  await expect(page.getByRole("tooltip")).toContainText(`Commit ${index}`);
});

test("closes a commit card when the pointer leaves the subject sideways without selecting it", async ({
  workbench: page,
}) => {
  const list = page.getByRole("listbox", { name: "Commits" });
  const row = list.getByRole("option").filter({ hasText: "Commit 2" });
  const subject = row.getByText("Commit 2", { exact: true });
  const card = page.getByRole("tooltip");
  await subject.hover();
  await expect(card).toContainText("Line 80");
  const box = (await subject.boundingBox())!;
  await page.mouse.move(box.x + box.width + 20, box.y + box.height / 2);
  await expect(card).toHaveCount(0);
  await expect(row).toHaveAttribute("aria-selected", "false");
  await subject.click();
  await expect(row).toHaveAttribute("aria-selected", "true");
});

test("keeps a commit tooltip open while its long message scrolls, and closes it when the log scrolls", async ({
  workbench: page,
}) => {
  const list = page.getByRole("listbox", { name: "Commits" });
  await list.getByText("Commit 2", { exact: true }).hover();
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toContainText("Line 80");
  const box = (await tooltip.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.wheel(0, 400);
  await expect.poll(() => tooltip.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  await expect(tooltip).toBeVisible();
  await list.evaluate((element) => (element.scrollTop += 260));
  await expect(tooltip).toHaveCount(0);
});
