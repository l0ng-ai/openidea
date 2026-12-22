import { expect, stubDesktop, test } from "./fixtures";

test.beforeEach(async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    const root = "/dev/acme-api";
    const branch = { head: "feature", headCommit: "ccc", upstream: null, ahead: 0, behind: 0, operation: null };
    h.vcs_roots = () => [root, "/dev/web", "/dev/service"].map((repo) => ({ ...branch, root: repo, kind: "git" }));
    h.vcs_branch_info = () => branch;
    h.vcs_status = () => [];
    h.vcs_tags = () => [];
    h.vcs_branches = () => ["main", "dev"].map((name) => ({ name, current: false, remote: false, commit: "aaa" }));
    h.vcs_review_summary = ({ repo, target, detail }) => {
      if (repo === "/dev/service") throw { kind: "unavailable", message: "Review unavailable" };
      const {
        kind,
        base = "main",
        oldest,
        newest,
      } = target as { kind: string; base?: string | null; oldest?: string; newest?: string };
      const path = kind === "range" ? oldest + "-" + (newest ?? "local") + ".txt" : "inventory.txt";
      const total = kind === "all" && base === "dev" ? 0 : 1;
      return {
        head: "ccc",
        branch: "feature",
        base: base ?? "main",
        mergeBase: "aaa",
        reason: null,
        total,
        endpoints: { from: oldest === "ccc" ? "bbb" : "aaa", to: newest ?? null },
        files: detail === "files" ? (total ? [{ path, kind: "modified", oldPath: null }] : []) : null,
      };
    };
    h.vcs_review_commits = () => ({
      total: 2,
      commits: [
        { id: "bbb", parents: ["aaa"], subject: "Add inventory" },
        { id: "ccc", parents: ["bbb"], subject: "List inventory" },
      ],
    });
    h.vcs_review_details = ({ paths }) =>
      (paths as { path: string }[]).map(({ path }) => ({ path, added: 1, removed: 1, viewed: null, snapshot: null }));
    h.vcs_file_at = ({ rev }) => String(rev) + "\n";
    h.vcs_diff_entries = () => [];
    const path = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ path);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
    await refreshNow();
  });
});

test("paints the file's top border above the sticky header cover", async ({ workbench: page }) => {
  await page.evaluate(() => {
    window.__ipc.handlers.vcs_file_at = () => "previous entry\n".repeat(100);
  });
  await page.keyboard.press("Meta+Alt+Shift+d");
  const scroll = page.locator("[data-combined-scroll]");
  const block = scroll.locator("[data-combined-block]").first();
  const header = block.getByRole("button", { name: "Collapse File" }).locator("..");
  await expect(block.locator(".cm-content").first()).toBeVisible();
  for (const offset of [0, 64]) {
    await scroll.evaluate((el, y) => (el.scrollTop = y), offset);
    await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(offset);
    // A computed border can still be painted over by the header's background.
    const png = await header.screenshot({ scale: "css", animations: "disabled" });
    const edges = await header.evaluate(async (_, data) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const pixel = (x: number, y: number) => Array.from(ctx.getImageData(x, y, 1, 1).data);
      return { top: pixel(30, 0), side: pixel(0, 20), corner: pixel(0, 0) };
    }, png.toString("base64"));
    expect(edges.top).toEqual(edges.side);
    expect(edges.top).not.toEqual(edges.corner);
  }
});

test("keeps the file name and Viewed checkbox in a narrow review header", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 800, height: 500 });
  await page.keyboard.press("Meta+Alt+Shift+d");
  await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
  const block = page.locator('[data-combined-block="/dev/acme-api/inventory.txt"]');
  const files = page.getByRole("listbox", { name: "Changed Files", exact: true });
  await expect(files.getByText("+1").first()).toBeVisible();
  const width = await block
    .getByText("inventory.txt", { exact: true })
    .first()
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(width).toBeGreaterThan(40);
  await expect(block.getByRole("checkbox", { name: "Viewed" })).toBeInViewport();
  await expect(block.getByText("+1")).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(block.getByText("+1")).toBeVisible();
  await expect(block.getByText("Viewed")).toBeVisible();
});

test("reviews a range through local changes, then adds another repository", async ({ workbench: page }) => {
  const counter = page.getByRole("button", { name: "Review 2 files", exact: true });
  await expect(counter).toHaveText("Review 2 files");
  await counter.hover();
  await expect(page.getByText("Review branch and uncommitted changes across all repositories")).toBeVisible();
  await counter.click();
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  const files = page.getByRole("listbox", { name: "Changed Files", exact: true });
  await expect(files.getByText("inventory.txt")).toHaveCount(2);
  await expect(commits).toContainText("Review unavailable");
  await commits.getByText("Add inventory").first().click();
  await expect(files.getByText("bbb-bbb.txt")).toBeVisible();
  await page.keyboard.press("Meta+Alt+Shift+d");
  await expect(files.getByText("bbb-bbb.txt")).toBeVisible();
  await commits
    .getByText("Uncommitted")
    .first()
    .click({ modifiers: ["Shift"] });
  await expect(files.getByText("bbb-local.txt")).toBeVisible();
  await commits
    .getByText("List inventory")
    .last()
    .click({ modifiers: ["Meta"] });
  await expect(files.getByText("ccc-ccc.txt")).toBeVisible();
  await expect(files.getByText("bbb-local.txt")).toBeVisible();
  await page.keyboard.press("Meta+w");
  await expect(commits).toHaveCount(0);
  await counter.click();
  await expect(files.getByText("ccc-ccc.txt")).toBeVisible();
  await expect(files.getByText("bbb-local.txt")).toBeVisible();
  await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    const read = h.vcs_roots!;
    h.vcs_roots = async (args) => ((await read(args)) as { root: string }[]).filter((r) => r.root !== "/dev/web");
    const source = "/src/features/vcs/store.ts";
    const { refreshNow } = await import(/* @vite-ignore */ source);
    await refreshNow();
  });
  await expect(commits.getByRole("option", { selected: true })).toContainText("All Changes");
  await expect(files.getByRole("option", { selected: true })).toContainText("inventory.txt");
  await expect(page.getByText("The selected commits are no longer in this review. Showing All Changes.")).toBeVisible();
});

test("keeps review available from the branch menu at zero net changes", async ({ workbench: page }) => {
  await page.locator('[data-branches-widget="toolbar"]').click();
  await page.getByRole("option", { name: /Review Changes/ }).click();
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  for (const repo of ["acme-api", "web"]) {
    await commits.getByRole("button", { name: "Choose base branch for " + repo }).click();
    await page.getByRole("option", { name: /dev/ }).filter({ hasText: "dev" }).first().click();
  }
  await expect(page.getByRole("button", { name: /^Review \d+ files?$/ })).toHaveCount(0);
  await expect(commits.getByText("Add inventory")).toHaveCount(2);
  await page.locator('[data-branches-widget="toolbar"]').click();
  await expect(page.getByRole("option", { name: /Review Changes/ })).toBeVisible();
});

test("F7 from the commits list asks before changing commits and Shift+F7 reverses it", async ({ workbench: page }) => {
  await page.keyboard.press("Meta+Alt+Shift+d");
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  await commits.getByText("Add inventory").first().click();
  const blocks = page.locator("[data-combined-scroll]");
  await expect(blocks.locator(".cm-content").first()).toBeVisible();
  await commits.focus();
  await page.keyboard.press("F7");
  await expect(page.getByText("Press again to continue to the adjacent commit")).toBeVisible();
  await page.keyboard.press("F7");
  await expect(blocks.getByRole("region", { name: "ccc-ccc.txt", exact: true })).toBeVisible();
  await expect(blocks.locator(".cm-content").first()).toBeVisible();
  await page.keyboard.press("Shift+F7");
  await expect(page.getByText("Press again to continue to the adjacent commit")).toBeVisible();
  await page.keyboard.press("Shift+F7");
  await expect(blocks.getByRole("region", { name: "bbb-bbb.txt", exact: true })).toBeVisible();
});

test("F7 in a multi-root selection asks before moving between repositories and stays inside it", async ({
  workbench: page,
}) => {
  await page.keyboard.press("Meta+Alt+Shift+d");
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  await commits.getByText("Add inventory").first().click();
  await commits
    .getByText("List inventory")
    .last()
    .click({ modifiers: ["Meta"] });
  const files = page.getByRole("listbox", { name: "Changed Files", exact: true });
  await expect(files.getByText("ccc-ccc.txt")).toBeVisible();
  await files.getByText("bbb-bbb.txt").click();
  await files.focus();
  await page.keyboard.press("F7");
  await expect(page.getByText("Press again to continue in web")).toBeVisible();
  await page.keyboard.press("F7");
  await expect(files.getByRole("option", { selected: true })).toContainText("ccc-ccc.txt");
  await page.keyboard.press("F7");
  await expect(commits.getByRole("option", { selected: true })).toHaveCount(2);
});

test("reopens a nested commit and falls back when it leaves the review", async ({ workbench: page }) => {
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    const read = h.vcs_review_commits!;
    h.vcs_review_commits = (args) => {
      if (args.repo !== "/dev/acme-api") return read(args);
      const child = (args.range as { tip: string }).tip === "side";
      const commit = child
        ? { id: "side", parents: ["aaa"], subject: "Add item" }
        : { id: "ccc", parents: ["aaa", "side"], subject: "Merge inventory" };
      return { total: 1, commits: [commit] };
    };
  });
  const open = () => page.keyboard.press("Meta+Alt+Shift+d");
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  const selected = commits.getByRole("option", { selected: true });
  const close = async () => {
    await page.keyboard.press("Meta+w");
    await expect(commits).toHaveCount(0);
  };
  await open();
  await commits.getByRole("button", { name: "Expand Merge" }).click();
  await commits.getByText("Add item").click();
  await expect(page.getByRole("region", { name: "side-side.txt", exact: true })).toBeVisible();
  await close();
  await open();
  await expect(selected).toContainText("Add item");
  await expect(page.getByRole("region", { name: "side-side.txt", exact: true })).toBeVisible();
  await close();
  await page.evaluate(() => {
    window.__ipc.handlers.vcs_review_commits = () => ({ total: 0, commits: [] });
  });
  await open();
  await expect(selected).toContainText("All Changes");
  await expect(page.getByText("The selected commits are no longer in this review. Showing All Changes.")).toBeVisible();
});

for (const failure of ["summary", "history"] as const) {
  test("restores the saved commit after retrying the " + failure, async ({ workbench: page }) => {
    const commits = page.getByRole("listbox", { name: "Commits", exact: true });
    await page.keyboard.press("Meta+Alt+Shift+d");
    await commits.getByText("Add inventory").first().click();
    const file = page.getByRole("region", { name: "bbb-bbb.txt", exact: true });
    await expect(file).toBeVisible();
    await page.keyboard.press("Meta+w");
    await expect(commits).toHaveCount(0);
    await page.evaluate((failure) => {
      const handlers = window.__ipc.handlers;
      const command = failure === "summary" ? "vcs_review_summary" : "vcs_review_commits";
      const read = handlers[command]!;
      window.__releaseActions = () => {
        handlers[command] = read;
      };
      handlers[command] = (args) => {
        if (args.repo === "/dev/acme-api" && (failure === "history" || args.detail === "files")) {
          throw { kind: "unavailable", message: "Temporary read failure" };
        }
        return read(args);
      };
    }, failure);
    await page.keyboard.press("Meta+Alt+Shift+d");
    const row = commits.getByRole("option").filter({ hasText: "Temporary read failure" });
    await expect(row).toBeVisible();
    await page.evaluate(() => window.__releaseActions?.());
    if (failure === "summary") await row.getByRole("button", { name: "Retry" }).click();
    else await row.click();
    await expect(commits.getByRole("option", { selected: true })).toContainText("Add inventory");
    await expect(file).toBeVisible();
  });
}

test("a manual selection wins while the previous commit is loading", async ({ workbench: page }) => {
  await page.keyboard.press("Meta+Alt+Shift+d");
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  await commits.getByText("Add inventory").first().click();
  await expect(page.getByRole("region", { name: "bbb-bbb.txt", exact: true })).toBeVisible();
  await page.keyboard.press("Meta+w");
  await expect(commits).toHaveCount(0);
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    const read = h.vcs_review_commits!;
    const pending = new Promise<void>((resolve) => {
      window.__releaseActions = resolve;
    });
    h.vcs_review_commits = async (args) => {
      if (args.repo === "/dev/acme-api") await pending;
      return read(args);
    };
  });
  await page.keyboard.press("Meta+Alt+Shift+d");
  await commits.getByText("List inventory").click();
  await page.evaluate(() => window.__releaseActions?.());
  await expect(commits.getByText("Add inventory")).toHaveCount(2);
  await expect(commits.getByRole("option", { selected: true })).toContainText("List inventory");
  await expect(page.getByRole("region", { name: "ccc-ccc.txt", exact: true })).toBeVisible();
});

test("keeps a hidden child across a new HEAD and navigates from the collapsed merge", async ({ workbench: page }) => {
  await page.evaluate(() => {
    window.__ipc.handlers.vcs_review_commits = ({ range }) => {
      const { tip } = range as { tip: string };
      const commits =
        tip === "side"
          ? [{ id: "side", parents: ["aaa"], subject: "Add item" }]
          : [
              { id: "bbb", parents: ["aaa"], subject: "Add inventory" },
              { id: "ccc", parents: ["bbb", "side"], subject: "Merge inventory" },
              ...(tip === "new" ? [{ id: "new", parents: ["ccc"], subject: "Refresh inventory" }] : []),
            ];
      return { total: commits.length, commits };
    };
  });
  await page.keyboard.press("Meta+Alt+Shift+d");
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  await commits.getByRole("button", { name: "Expand Merge" }).first().click();
  await commits.getByText("Add item").click();
  await commits.getByRole("button", { name: "Collapse Merge" }).click();
  await expect(commits.getByText("Add item")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Previous Commit", exact: true })).toBeEnabled();
  await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    const read = h.vcs_review_summary!;
    h.vcs_review_summary = async (args) => ({ ...((await read(args)) as object), head: "new" });
    const source = "/src/features/vcs/store.ts";
    const { refreshNow } = await import(/* @vite-ignore */ source);
    await refreshNow();
  });
  await expect(commits.getByText("Refresh inventory").first()).toBeVisible();
  await expect(page.getByRole("region", { name: "side-side.txt", exact: true })).toBeVisible();
  await commits.focus();
  await page.keyboard.press("F7");
  await expect(page.getByText("Press again to continue to the adjacent commit")).toBeVisible();
  await page.keyboard.press("F7");
  await expect(commits.getByRole("option", { selected: true })).toContainText("Refresh inventory");
});

test("loads the next page before leaving an expanded merge", async ({ workbench: page }) => {
  await page.evaluate(() => {
    window.__ipc.handlers.vcs_review_commits = ({ range, offset }) => {
      if ((range as { tip: string }).tip !== "side")
        return {
          total: 2,
          commits: [
            { id: "merge", parents: ["aaa", "side"], subject: "Merge inventory" },
            { id: "ccc", parents: ["merge"], subject: "List inventory" },
          ],
        };
      return {
        total: 301,
        commits: Array.from({ length: offset ? 1 : 300 }, (_, i) => {
          const n = i + Number(offset) + 1;
          return { id: "r" + n, subject: "Inventory " + n, parents: ["p" + n] };
        }),
      };
    };
  });
  await page.keyboard.press("Meta+Alt+Shift+d");
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  await commits.getByRole("button", { name: "Expand Merge" }).first().click();
  await expect(commits.getByText("Inventory 1", { exact: true })).toBeVisible();
  await commits.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await commits.getByText("Inventory 300", { exact: true }).click();
  const next = page.getByRole("button", { name: "Next Commit", exact: true });
  await next.click();
  await expect(commits.getByRole("option", { selected: true })).toContainText("Inventory 301");
  await page.keyboard.press("Meta+w");
  await expect(commits).toHaveCount(0);
  await page.keyboard.press("Meta+Alt+Shift+d");
  await expect(commits.getByRole("option", { selected: true })).toContainText("Inventory 301");
  await next.click();
  await expect(commits.getByRole("option", { selected: true })).toContainText("List inventory");
});

test("does not stop at an empty working tree and searches for the base from the keyboard", async ({
  workbench: page,
}) => {
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    const read = h.vcs_review_summary!;
    h.vcs_review_summary = (args) =>
      (args.target as { kind: string }).kind === "uncommitted" ? { total: 0 } : read(args);
  });
  await page.keyboard.press("Meta+Alt+Shift+d");
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  await expect(commits.getByText("Add inventory")).toHaveCount(2);
  await expect(commits.getByText("Uncommitted")).toHaveCount(0);
  const picker = commits.getByRole("button", { name: "Choose base branch for web" });
  await picker.focus();
  await page.keyboard.press("Enter");
  const search = page.getByRole("combobox", { name: "Base branch" });
  await expect(search).toBeFocused();
  const branches = page.getByRole("listbox", { name: "Branches" });
  await expect(branches.getByRole("option", { name: /Base branch main/ })).toBeVisible();
  await expect(search).toHaveAttribute("aria-controls", (await branches.getAttribute("id"))!);
  await search.press("ArrowDown");
  await expect(search).toBeFocused();
  const active = branches.getByRole("option", { selected: true });
  await expect(search).toHaveAttribute("aria-activedescendant", (await active.getAttribute("id"))!);
  await expect(active).toContainText("dev");
  await search.fill("dev");
  await expect(branches.getByRole("option")).toHaveCount(1);
  await expect(search).toHaveAttribute("aria-activedescendant", (await active.getAttribute("id"))!);
  await search.press("Enter");
  await expect(picker).toContainText("dev");
});

for (const wheel of [false, true])
  test(
    wheel
      ? "a wheel scroll interrupts the pending reveal"
      : "reveals the last file when the preceding blocks grow after scrolling",
    async ({ workbench: page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const count = 6000;
      await page.evaluate((n) => {
        const h = window.__ipc.handlers;
        const read = h.vcs_review_summary!;
        h.vcs_review_summary = (args) =>
          (args.target as { kind: string }).kind === "range"
            ? {
                head: "ccc",
                branch: "feature",
                base: null,
                mergeBase: null,
                reason: null,
                total: n,
                endpoints: { from: "aaa", to: "bbb" },
                files:
                  args.detail === "files"
                    ? Array.from({ length: n }, (_, i) => ({
                        kind: "added",
                        path: "item-" + i + ".txt",
                        oldPath: null,
                      }))
                    : null,
              }
            : read(args);
        const ready = new Promise<void>((resolve) => {
          window.__releaseActions = resolve;
        });
        h.vcs_file_at = async ({ path }) => {
          if (Number(String(path).match(/item-(\d+)/)?.[1]) > n / 2) await ready;
          return Array.from({ length: 36 }, (_, i) => "Line " + i).join("\n");
        };
      }, count);
      await page.keyboard.press("Meta+Alt+Shift+d");
      const commits = page.getByRole("listbox", { name: "Commits", exact: true });
      await commits.getByText("Add inventory").first().click();
      const files = page.getByRole("listbox", { name: "Changed Files", exact: true });
      const scroll = page.locator("[data-combined-scroll]");
      await expect(scroll.locator('[data-index="0"] .cm-content').first()).toContainText("Line 35");
      await files.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      const last = "item-" + (count - 1) + ".txt";
      await files.getByText(last).click();
      const block = scroll.locator('[data-index="' + (count - 1) + '"]');
      await expect(block).toBeInViewport();
      if (wheel) {
        await scroll.hover();
        await page.mouse.wheel(0, -2400);
        await expect(block).not.toBeInViewport();
      }
      // Let the virtualizer finish its initial scroll before the files arrive.
      await page.evaluate(async () => {
        for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
        window.__releaseActions?.();
        for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame);
      });
      if (wheel) {
        await expect(block).not.toBeInViewport();
        await expect(files.getByRole("option", { selected: true })).not.toContainText(last);
        return;
      }
      await expect(block.locator(".cm-content").first()).toContainText("Line 35", { timeout: 3000 });
      await expect(block).toBeInViewport({ ratio: 0.5, timeout: 3000 });
      await expect(files.getByRole("option", { selected: true })).toContainText(last, { timeout: 2000 });
    },
  );

test("shares viewed patches across selections, preserves a manual expansion and hides stale marks while editing", async ({
  workbench: page,
}) => {
  await page.evaluate(() => {
    const read = window.__ipc.handlers.vcs_review_summary!;
    window.__ipc.handlers.vcs_review_summary = async (args) => {
      const summary = (await read(args)) as { files: { path: string }[] | null };
      if (summary.files?.length) summary.files[0]!.path = "inventory.txt";
      return summary;
    };
    window.__ipc.handlers.vcs_review_details = ({ paths }) =>
      (paths as { path: string }[]).map(({ path }) => ({
        path,
        added: 1,
        removed: 1,
        viewed: "a".repeat(64),
        snapshot: "one",
      }));
  });
  await page.keyboard.press("Meta+Alt+Shift+d");
  const files = page.getByRole("listbox", { name: "Changed Files", exact: true });
  const block = page.locator('[data-combined-block="/dev/acme-api/inventory.txt"]');
  const check = files.getByRole("checkbox").first();
  await check.check();
  await expect(block).toHaveAttribute("data-collapsed", "true");
  await expect(page.getByText("1 of 2 viewed")).toBeVisible();
  await block.getByRole("button", { name: "Expand File" }).click();
  await expect(block.getByRole("checkbox")).toBeChecked();
  await page.evaluate(async () => {
    const source = "/src/editor/core/model/document.ts";
    const { useDocMeta } = await import(/* @vite-ignore */ source);
    useDocMeta.setState({ "/dev/acme-api/inventory.txt": { dirty: true, indent: { tabSize: 2, insertSpaces: true } } });
  });
  await expect(check).toBeDisabled();
  await expect(check).not.toBeChecked();
  await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    const ready = new Promise<void>((resolve) => {
      window.__releaseActions = resolve;
    });
    const read = h.vcs_review_summary!;
    h.vcs_review_summary = async (args) => {
      await ready;
      return read(args);
    };
    const details = h.vcs_review_details!;
    h.vcs_review_details = (args) =>
      (args.endpoints as { to: string | null }).to
        ? details(args)
        : [{ path: "inventory.txt", added: 2, removed: 1, viewed: "b".repeat(64), snapshot: "two" }];
    const source = "/src/editor/core/model/document.ts";
    const { useDocMeta } = await import(/* @vite-ignore */ source);
    useDocMeta.setState({
      "/dev/acme-api/inventory.txt": { dirty: false, indent: { tabSize: 2, insertSpaces: true } },
    });
  });
  await expect(check).toBeDisabled();
  await expect(check).not.toBeChecked();
  await page.evaluate(() => window.__releaseActions?.());
  await expect(check).toBeEnabled();
  await expect(check).not.toBeChecked();
  await expect(files.getByText("+2")).toHaveCount(1);
  const commits = page.getByRole("listbox", { name: "Commits", exact: true });
  await commits.getByText("Add inventory").first().click();
  await expect(files.getByRole("checkbox")).toBeChecked();
  await expect(page.getByText("1 of 1 viewed")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(files).toHaveCount(0);
  await page.keyboard.press("Meta+Alt+Shift+d");
  await page.getByText("Add inventory", { exact: true }).first().click();
  await expect(files.getByRole("checkbox")).toBeChecked();
  await files.getByRole("checkbox").press("Space");
  await expect(files.getByRole("checkbox")).not.toBeChecked();
});

for (const scenario of ["exact", "partial", "unverified", "rewritten", "removed", "retained"]) {
  test("refreshes the review selection after a commit: " + scenario, async ({ workbench: page }) => {
    await page.evaluate((scenario) => {
      const h = window.__ipc.handlers;
      h.vcs_review_details = ({ paths, endpoints }) =>
        (paths as { path: string }[]).map(({ path }) => ({
          path,
          added: 1,
          removed: 1,
          viewed: "b".repeat(64),
          snapshot:
            scenario === "unverified"
              ? null
              : scenario === "partial" && (endpoints as { to: string | null }).to
                ? "part"
                : "all",
        }));
    }, scenario);
    await page.keyboard.press("Meta+Alt+Shift+d");
    const commits = page.getByRole("listbox", { name: "Commits", exact: true });
    const files = page.getByRole("listbox", { name: "Changed Files", exact: true });
    const committed = scenario === "removed" || scenario === "retained";
    await commits
      .getByText(committed ? "List inventory" : "Uncommitted")
      .first()
      .click();
    await expect(files.getByText(committed ? "ccc-ccc.txt" : "inventory.txt")).toHaveCount(1);
    await expect(files.getByText("+1")).toBeVisible();
    await page.evaluate(async (scenario) => {
      const h = window.__ipc.handlers;
      const read = h.vcs_review_summary!;
      h.vcs_review_summary = async (args) => {
        const original = (await read(args)) as { files: { path: string }[] | null };
        if (args.repo !== "/dev/acme-api") return original;
        const target = args.target as { kind: string; newest?: string };
        if (target.newest === "ddd" && original.files) original.files[0]!.path = "inventory.txt";
        if (target.kind === "uncommitted") return { ...original, head: "ddd", total: 0, files: [] };
        return { ...original, head: "ddd" };
      };
      const previous = h.vcs_review_commits!;
      h.vcs_review_commits = (args) => {
        if (args.repo !== "/dev/acme-api") return previous(args);
        const retained = scenario !== "removed" && scenario !== "rewritten";
        return {
          total: retained ? 2 : 1,
          commits: [
            ...(retained ? [{ id: "ccc", parents: ["bbb"], subject: "List inventory" }] : []),
            { id: "ddd", parents: [retained ? "ccc" : "aaa"], subject: "Update inventory" },
          ],
        };
      };
      const source = "/src/features/vcs/store.ts";
      const { refreshNow } = await import(/* @vite-ignore */ source);
      await refreshNow();
    }, scenario);
    await expect(commits.getByText("Update inventory")).toBeVisible();
    const selected = commits.getByRole("option", { selected: true });
    if (scenario === "exact") await expect(selected).toContainText("Update inventory");
    else if (scenario === "retained") await expect(selected).toContainText("List inventory");
    else if (scenario === "removed") {
      await expect(selected).toContainText("All Changes");
      await expect(
        page.getByText("The selected commits are no longer in this review. Showing All Changes."),
      ).toBeVisible();
    } else {
      await expect(selected).toContainText("Uncommitted");
      await expect(
        page.getByText("Could not match the previous changes to the new commit. Staying on Uncommitted."),
      ).toBeVisible();
    }
  });
}

test("keeps the visible file and its offset when earlier changes appear, then selects the nearest survivor", async ({
  workbench: page,
}) => {
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    const read = h.vcs_review_summary!;
    h.vcs_review_summary = async (args) => {
      const original = (await read(args)) as { files: unknown[] | null };
      if (args.repo !== "/dev/acme-api") return original;
      const first = Number(localStorage.getItem("first") ?? 10);
      const files = Array.from({ length: 40 - first }, (_, i) => ({
        kind: "added",
        path: "item-" + (i + first) + ".txt",
        oldPath: null,
      })).filter((f) => !localStorage.getItem("remove") || f.path !== "item-15.txt");
      return { ...original, total: files.length, files: original.files ? files : null };
    };
  });
  await page.keyboard.press("Meta+Alt+Shift+d");
  const files = page.getByRole("listbox", { name: "Changed Files", exact: true });
  await files.getByText("item-15.txt").click();
  const scroller = page.locator("[data-combined-scroll]");
  const block = page.locator('[data-combined-block="/dev/acme-api/item-15.txt"]');
  await expect(block).toBeInViewport();
  await block.getByRole("button", { name: "Collapse File" }).focus();
  await scroller.evaluate(async (el) => {
    el.scrollTop += 17;
    for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame);
  });
  const offset = () => block.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  const before = await offset();
  await page.keyboard.press("Meta+w");
  await expect(scroller).toHaveCount(0);
  await page.keyboard.press("Meta+Alt+Shift+d");
  await expect(files.getByRole("option", { selected: true })).toContainText("item-15.txt");
  await expect.poll(offset).toBe(before);
  await block.getByRole("button", { name: "Collapse File" }).focus();
  const refresh = (key: string) =>
    page.evaluate(async (key) => {
      localStorage.setItem(key, "1");
      const source = "/src/features/vcs/store.ts";
      const { refreshNow } = await import(/* @vite-ignore */ source);
      await refreshNow();
    }, key);
  await refresh("first");
  await expect(scroller.locator('[data-index="14"]')).toContainText("item-15.txt");
  await scroller.evaluate(async () => {
    for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame);
  });
  await expect.poll(offset).toBe(before);
  await expect(block.getByRole("button", { name: "Collapse File" })).toBeFocused();
  await refresh("remove");
  await expect(files.getByRole("option", { selected: true })).toContainText("item-16.txt");
  await expect(scroller).toBeFocused();
});
