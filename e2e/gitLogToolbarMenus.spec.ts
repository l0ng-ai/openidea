/**
 * Git Log toolbar buttons close their popup when clicked again, as in IDEA, instead of
 * keeping it open (Branch) or replaying its opening (the menus). Git is stubbed at the IPC layer.
 */
import type { Locator, Page } from "@playwright/test";
import { expect, ipcCalls, openFromTree, stubDesktop, test, testWindows } from "./fixtures";

test.beforeEach(async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const id = (i: number) => i.toString(16).padStart(40, "0");
    const commits = Array.from({ length: 20 }, (_, i) => ({
      id: id(i),
      shortId: id(i).slice(-8),
      parents: i + 1 < 20 ? [id(i + 1)] : [],
      refs: i === 0 ? ["HEAD", "main"] : [],
      author: "Author",
      email: "author@example.com",
      timeMs: 20 - i,
      summary: `Commit ${i}`,
      message: `Commit ${i}`,
    }));
    const h = window.__ipc.handlers;
    h.vcs_log = ({ query }) => {
      const { skip, limit, range } = query as { skip: number; limit: number; range?: string };
      return range ? [] : commits.slice(skip, limit ? skip + limit : undefined);
    };
    h.vcs_log_refs = () => ({});
    h.vcs_log_users = () => ["Author <author@example.com>"];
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
      (revisions as string[]).map(() => ({
        message: "",
        containingBranches: [],
        signature: "N",
        signer: "",
        key: "",
        fingerprint: "",
      }));
    const storeModule = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storeModule);
    useVcs.setState({ available: true, root, repo: root, roots: [root], branchesLoaded: true });
    const contextModule = "/src/platform/context.ts";
    const { setContext } = await import(/* @vite-ignore */ contextModule);
    setContext("vcsAvailable", true);
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("vcs.showLog");
  });
  await expect(page.getByRole("listbox", { name: "Commits" }).getByRole("option").first()).toBeVisible();
});

test("the Git header opens independent logs with the current filters", async ({ workbench: page }) => {
  const tabs = page.getByRole("tablist", { name: "Git" });
  const tab = (name: string) => tabs.getByRole("tab", { name, exact: true });
  const add = page.getByRole("button", { name: "Open New Git Log Tab", exact: true });
  const filters = page.getByRole("toolbar", { name: "Log filters" });
  const matchCase = filters.getByRole("button", { name: "Match Case" });
  const regex = filters.getByRole("button", { name: "Regex" });
  const commits = page.getByRole("listbox", { name: "Commits" });
  const commit = (n: number) => commits.getByRole("option", { name: new RegExp(`\\bCommit ${n}\\b`) });

  const lastTab = await tabs.getByRole("tab").last().boundingBox();
  const button = await add.boundingBox();
  const gap = button!.x - (lastTab!.x + lastTab!.width);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(8);

  await matchCase.click();
  await commit(1).click();
  await add.click();
  await expect(tab("Log: 1")).toHaveAttribute("aria-selected", "true");
  await expect(matchCase).toHaveAttribute("aria-pressed", "true");
  await regex.click();
  await commit(2).click();
  await add.click();
  await expect(tab("Log: 2")).toHaveAttribute("aria-selected", "true");
  await expect(regex).toHaveAttribute("aria-pressed", "true");
  await matchCase.click();
  await commit(3).click();

  await tab("Log").click();
  await expect(matchCase).toHaveAttribute("aria-pressed", "true");
  await expect(regex).toHaveAttribute("aria-pressed", "false");
  await expect(commit(1)).toHaveAttribute("aria-selected", "true");
  await tab("Log: 1").click();
  await expect(matchCase).toHaveAttribute("aria-pressed", "true");
  await expect(regex).toHaveAttribute("aria-pressed", "true");
  await expect(commit(2)).toHaveAttribute("aria-selected", "true");
  await tab("Log: 1").locator("..").getByRole("button", { name: "Close Tab" }).click();
  await tab("Log: 2").click();
  await expect(matchCase).toHaveAttribute("aria-pressed", "false");
  await expect(commit(3)).toHaveAttribute("aria-selected", "true");
  await add.click();
  await expect(tab("Log: 1")).toHaveAttribute("aria-selected", "true");
  await expect(tab("Log: 2")).toHaveAttribute("aria-selected", "false");
  await filters.getByRole("button", { name: "Open Another Log Tab" }).click();
  await page.getByRole("menuitem", { name: "In Tool Window" }).click();
  await expect(tab("Log: 3")).toHaveAttribute("aria-selected", "true");
  await expect(matchCase).toHaveAttribute("aria-pressed", "false");
  await expect(regex).toHaveAttribute("aria-pressed", "true");
});

async function openLogPathEditor(page: Page) {
  const toolbar = page.getByRole("toolbar", { name: "Log filters", exact: true });
  const filter = toolbar.getByRole("button", { name: /^Paths(:|$)/ });
  const overflow = toolbar.getByRole("button", { name: "More Filters", exact: true });
  const visible = await filter.isVisible();
  const anchor = visible ? filter : overflow;
  await anchor.click();
  if (!visible) await page.getByRole("menuitem", { name: /^Paths(:|$)/ }).click();
  await page.getByRole("menuitem", { name: "Select…", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Filter by Paths", exact: true });
  await expect(editor.getByRole("textbox", { name: "Paths", exact: true })).toBeFocused();
  return { anchor, editor };
}

test("the Git Log path editor anchors to its filter and wraps long paths", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1220, height: 760 });
  await page.evaluate(async () => {
    const logPath = "/src/features/vcs/logStore.ts";
    const optionsPath = "/src/features/vcs/logOptions.ts";
    const { setLogFilters } = await import(/* @vite-ignore */ logPath);
    const { setLogOptions } = await import(/* @vite-ignore */ optionsPath);
    setLogOptions({ showBranches: false, showDetails: false });
    setLogFilters({
      paths: ["/dev/acme-api/src/" + "settlement-".repeat(12) + "report.ts", "/dev/acme-api/docs/guide.md"],
    });
  });
  const { anchor, editor } = await openLogPathEditor(page);
  const input = editor.getByRole("textbox", { name: "Paths", exact: true });
  const popupBox = (await editor.boundingBox())!;
  const anchorBox = (await anchor.boundingBox())!;
  const gap = Math.min(
    Math.abs(popupBox.y - anchorBox.y - anchorBox.height),
    Math.abs(anchorBox.y - popupBox.y - popupBox.height),
  );
  expect(gap).toBeLessThanOrEqual(6);
  expect((await input.boundingBox())!.height).toBeGreaterThan(120);
  expect(await input.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(editor.getByText("One path per line", { exact: true })).toBeVisible();

  const grip = (await editor.getByRole("separator", { name: "Resize", exact: true }).boundingBox())!;
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 34, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await editor.boundingBox())!.height).toBeGreaterThan(popupBox.height + 20);
  await input.fill("src\ndocs/draft.md");
  await page.setViewportSize({ width: 460, height: 550 });
  const overflow = page.getByRole("toolbar", { name: "Log filters" }).getByRole("button", { name: "More Filters" });
  await expect(overflow).toBeVisible();
  await expect(input).toHaveValue("src\ndocs/draft.md");
  await expect(editor).toBeInViewport({ ratio: 0.98 });
  await input.press("Escape");
  await expect(editor).toHaveCount(0);
});

test("the narrow Git Log path editor applies with the primary shortcut and discards outside clicks", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 460, height: 550 });
  const { editor } = await openLogPathEditor(page);
  const input = editor.getByRole("textbox", { name: "Paths", exact: true });
  await expect(editor.getByRole("separator", { name: "Resize", exact: true })).toBeVisible();
  await expect(editor.getByRole("button", { name: "OK", exact: true })).toBeInViewport({ ratio: 0.98 });
  const modifier = await page.evaluate(async () => {
    const module = "/src/platform/keymap.ts";
    const { isMacHost } = await import(/* @vite-ignore */ module);
    return isMacHost() ? "Meta" : "Control";
  });
  await input.fill("src");
  await input.press("End");
  await input.press("Enter");
  await expect(input).toHaveValue("src\n");
  await input.fill("../outside");
  await input.press(`${modifier}+Enter`);
  await expect(editor.getByRole("alert")).toHaveText("Choose a path inside a repository.");
  await input.fill("src\ndocs/guide.md\nsrc");
  await input.press(`${modifier}+Enter`);
  await expect(editor).toHaveCount(0);

  const reopened = await openLogPathEditor(page);
  await expect(input).toHaveValue("src\ndocs/guide.md");
  await input.fill("discarded");
  await page.mouse.click(4, 4);
  await expect(reopened.editor).toHaveCount(0);
  const again = await openLogPathEditor(page);
  await expect(input).toHaveValue("src\ndocs/guide.md");
  await again.anchor.click();
  await expect(again.editor).toHaveCount(0);
});

test("Git Log separates commit message typography from compact metadata", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 860, height: 720 });
  await page.evaluate(() => {
    window.__ipc.handlers.vcs_log_details_batch = ({ revisions }) =>
      (revisions as string[]).map(() => ({
        message: "Commit 1\n\nUpdate checkout totals after applying shipping discounts.",
        containingBranches: ["feature/update-checkout-totals-and-apply-shipping-discounts".repeat(3)],
        signature: "N",
        signer: "",
        key: "",
        fingerprint: "",
      }));
  });
  const setEditorSize = (fontSize: number) =>
    page.evaluate(async (fontSize) => {
      const module = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ module);
      const { settings } = useProject.getState();
      useProject.setState({
        settings: { ...settings, editor: { ...settings?.editor, fontFamily: "Consolas", fontSize } },
      });
    }, fontSize);
  await setEditorSize(18);
  const commits = page.getByRole("listbox", { name: "Commits" });
  await commits.getByRole("option").filter({ hasText: "Commit 1" }).first().click();

  const message = page.locator("#message");
  const subject = message.getByText("Commit 1", { exact: true });
  const body = message.getByText("Update checkout totals after applying shipping discounts.", { exact: true });
  await expect(body).toHaveCSS("font-size", "18px");
  await expect(body).toHaveCSS("font-family", /Consolas/);
  await expect(subject).toHaveCSS("font-size", "18px");
  const author = message.getByTitle("Copy revision number").locator("..");
  const parent = message.getByText(/^Parent\s/);
  await expect(author).toHaveCSS("font-size", "12px");
  const authorBox = (await author.boundingBox())!;
  const parentBox = (await parent.boundingBox())!;
  expect(parentBox.y - authorBox.y - authorBox.height).toBeLessThanOrEqual(4);
  const signature = message.getByText(/Signature: Unsigned/);
  await signature.scrollIntoViewIfNeeded();
  await expect(signature).toBeInViewport();
  const overflow = await message.evaluate((el) => {
    const scroller = el.querySelector('[class*="_messageBox_"]')!;
    return scroller.scrollWidth - scroller.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(1);

  await setEditorSize(15);
  await expect(body).toHaveCSS("font-size", "15px");
  await expect(author).toHaveCSS("font-size", "12px");
});

test("compact Git Log refs give the subject room on either side", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 646, height: 720 });
  const refSubject = "Reconcile shipping credits";
  const longReference = "release-quarterly-settlement-and-backoffice-invoice-reconciliation";
  await page.evaluate(
    async ({ refSubject, longReference }) => {
      const optionsModule = "/src/features/vcs/logOptions.ts";
      const logModule = "/src/features/vcs/logStore.ts";
      const { setLogOptions } = await import(/* @vite-ignore */ optionsModule);
      const { useGitLog } = await import(/* @vite-ignore */ logModule);
      setLogOptions({ showBranches: false, showDetails: false });
      const [first, ...rest] = useGitLog.getState().commits;
      useGitLog.setState({
        commits: [{ ...first, summary: refSubject, message: refSubject, refs: [longReference] }, ...rest],
      });
    },
    { refSubject, longReference },
  );
  const row = page.getByRole("listbox", { name: "Commits" }).getByRole("option").filter({ hasText: refSubject });
  const subject = row.getByText(refSubject, { exact: true });
  const ref = row.getByTitle(longReference, { exact: true });
  const expectLayout = async () => {
    await expect
      .poll(() =>
        subject.evaluate((el) => {
          const text = document.createRange();
          text.selectNodeContents(el);
          return el.getBoundingClientRect().width + 0.02 >= text.getBoundingClientRect().width;
        }),
      )
      .toBe(true);
    await expect
      .poll(() =>
        ref.evaluate((el) => {
          const refs = el.parentElement!;
          return refs.clientWidth / refs.parentElement!.clientWidth;
        }),
      )
      .toBeLessThanOrEqual(0.34);
    await expect(ref).toHaveCSS("font-size", "12px");
    await expect(subject).toHaveCSS("font-size", "13px");
  };
  await expectLayout();
  await expect.poll(async () => (await subject.boundingBox())!.x < (await ref.boundingBox())!.x).toBe(true);

  await page.getByRole("toolbar", { name: "Log filters" }).getByRole("button", { name: "View Options" }).click();
  await page.getByRole("menuitemcheckbox", { name: "References on the Left" }).click();
  await expectLayout();
  await expect.poll(async () => (await subject.boundingBox())!.x > (await ref.boundingBox())!.x).toBe(true);
});

test("a second click on a Git Log toolbar button closes its popup", async ({ workbench: page }) => {
  const toolbar = page.getByRole("toolbar", { name: "Log filters" });
  const branchPopup = page.getByRole("dialog", { name: "Filter by Branch" });
  // Opened on HEAD: "Branch: HEAD".
  const branch = toolbar.getByRole("button", { name: /^Branch/ });
  await branch.click();
  await expect(branchPopup).toBeVisible();
  await branch.click();
  await expect(branchPopup).toBeHidden();

  // The menus: User, Date, Paths (fits at desktop width), then the toolbar's own dropdowns.
  const checkToggle = async (name: string, item: string) => {
    const button = toolbar.getByRole("button", { name, exact: true });
    const row = page.getByRole("menuitem", { name: item }).or(page.getByRole("menuitemcheckbox", { name: item }));
    await button.click();
    await expect(row).toBeVisible();
    await button.click();
    await expect(row).toBeHidden();
    // Still closed a moment later: the click did not open it again.
    await page.waitForTimeout(300);
    await expect(row).toBeHidden();
    // And a third click opens it again.
    await button.click();
    await expect(row).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(row).toBeHidden();
  };
  for (const [name, item] of [
    ["User", "Author <author@example.com>"],
    ["Date", "Last 7 Days"],
    ["Paths", "Select…"],
    ["Graph Options", "By Commit Date"],
    ["View Options", "Tag Names"],
  ] as const) {
    await checkToggle(name, item);
  }
  // When narrowed so Paths moves into overflow, More Filters toggles the same way.
  await page.setViewportSize({ width: 600, height: 550 });
  await checkToggle("More Filters", "Paths");
});

test("Git Log keeps filters and actions inside the commit pane at the minimum window width", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 400, height: 500 });
  const toolbar = page.getByRole("toolbar", { name: "Log filters" });
  const clippedButtons = () =>
    toolbar.evaluate((el) => {
      const bar = el.getBoundingClientRect();
      return Array.from(el.querySelectorAll("button"))
        .filter((button) => {
          if (getComputedStyle(button).visibility === "hidden") return false;
          const box = button.getBoundingClientRect();
          return box.width > 0 && (box.right > bar.right + 1 || box.bottom > bar.bottom + 1);
        })
        .map((button) => button.getAttribute("aria-label"));
    });
  await expect.poll(clippedButtons).toEqual([]);
  const search = toolbar.getByRole("textbox", { name: "Filter by message" });
  await expect(search).toBeVisible();
  expect((await search.boundingBox())!.width).toBeGreaterThan(12);
  await toolbar.getByRole("button", { name: "View Options" }).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Tag Names" })).toBeVisible();
  await page.keyboard.press("Escape");
  await toolbar.getByRole("button", { name: "More Filters" }).click();
  await expect(page.getByRole("menuitem", { name: "Paths" })).toBeVisible();
});

test("long Git Log filter values shorten inside their buttons", async ({ workbench: page }) => {
  const branchName = "feature/quarterly-settlement-and-backoffice-invoice-reconciliation";
  await page.setViewportSize({ width: 1120, height: 720 });
  await page.evaluate(async (branch) => {
    const logModule = "/src/features/vcs/logStore.ts";
    const optionsModule = "/src/features/vcs/logOptions.ts";
    const { setLogBranches } = await import(/* @vite-ignore */ logModule);
    const { setLogOptions } = await import(/* @vite-ignore */ optionsModule);
    setLogOptions({ showBranches: false, showDetails: false });
    setLogBranches([branch]);
  }, branchName);

  const toolbar = page.getByRole("toolbar", { name: "Log filters" });
  const branch = toolbar.getByRole("button", { name: `Branch: ${branchName}`, exact: true });
  const value = branch.getByText(branchName, { exact: true });
  const clear = toolbar.getByRole("button", { name: "Clear Branch filter", exact: true });
  for (const width of [1120, 680]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(branch).toBeVisible();
    await expect(value).toHaveCSS("text-overflow", "ellipsis");
    expect(
      await value.evaluate((label) => {
        const bounds = label.getBoundingClientRect();
        const button = label.closest("button")!.getBoundingClientRect();
        return label.scrollWidth > label.clientWidth && bounds.width > 0 && bounds.right <= button.right;
      }),
    ).toBe(true);
    await expect(branch).toHaveAttribute("title", branchName);
    await clear.click({ trial: true });
  }

  await page.setViewportSize({ width: 400, height: 560 });
  // The overflow is measured after the resize: open the menu once the filter has moved into it.
  await expect(branch).toBeHidden();
  await toolbar.getByRole("button", { name: "More Filters" }).click();
  await expect(page.getByRole("menuitem", { name: `Branch: ${branchName}`, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 680, height: 720 });
  await clear.click();
  await expect(toolbar.getByRole("button", { name: "Branch", exact: true })).toBeVisible();
  await expect(clear).toBeHidden();
});

test("a click in the User filter shows only that user's commits, without check marks", async ({ workbench: page }) => {
  const alice = "Alice <alice@example.com>";
  const bob = "Bob Smith <bob@example.com>";
  // Bob's older spelling and address, after his newest identity as `vcs_log_users` lists them.
  const bobBefore = ["bob.smith <bob@example.com>", "Bob SMITH <bob@work.example>"];
  await page.evaluate(
    async ([alice, bob, ...bobBefore]) => {
      const optionsModule = "/src/features/vcs/logOptions.ts";
      const { setLogOptions } = await import(/* @vite-ignore */ optionsModule);
      // Room for the User filter on the bar.
      setLogOptions({ showBranches: false, showDetails: false });
      const h = window.__ipc.handlers;
      h.vcs_log_users = () => [alice, "Author <author@example.com>", bob, ...bobBefore];
      const log = h.vcs_log!;
      h.vcs_log = (args) => {
        (window as { logAuthors?: unknown }).logAuthors = (args.query as { authors: string[] }).authors;
        return log(args);
      };
    },
    [alice, bob, ...bobBefore],
  );
  const toolbar = page.getByRole("toolbar", { name: "Log filters" });
  const user = toolbar.getByRole("button", { name: /^User/ });
  const item = (name: string) => page.getByRole("menuitem", { name, exact: true });
  const logAuthors = () => page.evaluate(() => (window as { logAuthors?: unknown }).logAuthors);

  // The menu opens with the users known so far and fetches the list in the background.
  await user.click();
  await page.keyboard.press("Escape");
  await expect(async () => {
    await user.click();
    try {
      await expect(item(alice)).toBeVisible({ timeout: 1000 });
    } catch (e) {
      await page.keyboard.press("Escape");
      throw e;
    }
  }).toPass();
  await item(alice).click();
  await expect(user).toHaveText(`User: ${alice}`);
  await expect.poll(logAuthors).toEqual([alice]);
  await user.click();
  await expect(page.getByRole("menuitemcheckbox", { name: alice, exact: true })).toHaveCount(0);
  // One entry per person, and it finds the commits of all their identities.
  await expect(page.getByRole("menuitem", { name: /bob/i })).toHaveCount(1);
  await item(bob).click();
  await expect(user).toHaveText(`User: ${bob}`);
  await expect.poll(logAuthors).toEqual([bob, ...bobBefore]);
});

test("Git Log puts affected changes on the changed-files toolbar and groups preview options", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  await page.evaluate(() => {
    window.__ipc.handlers.vcs_commit_files = () => [
      { path: "src/prices.ts", oldPath: null, kind: "modified" },
      { path: "docs/checkout.md", oldPath: null, kind: "modified" },
    ];
  });
  const commit = page.getByRole("listbox", { name: "Commits" }).getByRole("option").first();
  const toolbar = page.getByRole("toolbar", { name: "Changed files" });
  const tree = page.getByRole("tree", { name: "Changed files" });
  const prices = tree.getByText("prices.ts", { exact: true });
  const notes = tree.getByText("checkout.md", { exact: true });
  const affected = toolbar.getByRole("button", { name: "Show Only Affected Changes" });
  const viewOptions = toolbar.getByRole("button", { name: "View Options" });
  const menu = page.getByRole("menu");

  await commit.click();
  await expect(notes).toBeVisible();
  await expect(affected).toHaveCount(0);

  const filter = (paths: string[]) =>
    page.evaluate(async (paths) => {
      const mod = "/src/features/vcs/logStore.ts";
      const { setLogFilters } = await import(/* @vite-ignore */ mod);
      setLogFilters({ paths });
    }, paths);
  await filter(["/dev/acme-api/src"]);
  await commit.click();
  await expect(affected).toHaveAttribute("aria-pressed", "false");
  await affected.press("Space");
  await expect(affected).toHaveAttribute("aria-pressed", "true");
  await expect(prices).toBeVisible();
  await expect(notes).toHaveCount(0);

  await page.setViewportSize({ width: 490, height: 550 });
  await expect(affected).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      toolbar.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return [...el.querySelectorAll("button")].every((button) => {
          const box = button.getBoundingClientRect();
          return box.left >= bounds.left && box.right <= bounds.right && box.bottom <= bounds.bottom;
        });
      }),
    )
    .toBe(true);
  await viewOptions.click();
  await expect(menu.getByText("Layout", { exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitemcheckbox", { name: "Show Only Affected Changes" })).toHaveCount(0);
  const preview = menu.getByRole("menuitemcheckbox", { name: "Show Diff Preview" });
  await expect(preview).toHaveAttribute("aria-checked", "true");
  await preview.click();
  await viewOptions.click();
  await expect(preview).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await affected.click();
  await expect(notes).toBeVisible();

  await filter([]);
  await commit.click();
  await expect(affected).toHaveCount(0);
  await expect(notes).toBeVisible();
});

test("Git Log file selection stays in place and opens a diff on activation", async ({ workbench: page }) => {
  await page.clock.install();
  await page.evaluate(() => {
    window.__ipc.handlers.vcs_commit_files = () =>
      Array.from({ length: 30 }, (_, index) => ({
        path: `src/change-${String(index).padStart(2, "0")}.ts`,
        kind: "modified",
        oldPath: null,
      }));
  });
  await page.getByRole("listbox", { name: "Commits" }).getByRole("option").first().click();
  const tree = page.getByRole("tree", { name: "Changed files" });
  const first = tree.getByRole("treeitem", { name: "change-10.ts" });
  const second = tree.getByRole("treeitem", { name: "change-11.ts" });
  const firstDiff = page.getByRole("tab", { name: /^change-10\.ts/ });
  const secondDiff = page.getByRole("tab", { name: /^change-11\.ts/ });

  await tree.evaluate((el) => (el.scrollTop = 24 * 11));
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(second).toBeInViewport({ ratio: 1 });
  const scrollTop = () => tree.evaluate((el) => el.scrollTop);
  const initialScroll = await scrollTop();
  await first.click();
  await page.clock.runFor(150);
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(firstDiff).toHaveCount(0);
  expect(await scrollTop()).toBe(initialScroll);

  await first.dblclick();
  await expect(firstDiff).toHaveAttribute("aria-selected", "true");
  expect(await scrollTop()).toBe(initialScroll);

  await second.click();
  await expect(secondDiff).toHaveAttribute("aria-selected", "true");
  await expect(firstDiff).toHaveCount(0);
  await expect(second).toHaveAttribute("aria-selected", "true");
  expect(await scrollTop()).toBe(initialScroll);

  await secondDiff.dblclick(); // Keep the preview tab open.
  await first.click();
  await page.clock.runFor(150);
  await expect(firstDiff).toHaveCount(0);
  await expect(secondDiff).toHaveAttribute("aria-selected", "true");
  await tree.press("Enter");
  await expect(firstDiff).toHaveAttribute("aria-selected", "true");
});

testWindows("Ctrl+D in the Git Log file menu opens the selected historical diff", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  const revision = "1".padStart(40, "0");
  const parent = "2".padStart(40, "0");
  const path = "/dev/acme-api/src/orders.ts";
  await page.evaluate(
    ({ revision, path }) => {
      const h = window.__ipc.handlers;
      h.vcs_commit_files = () => [{ path: "src/orders.ts", kind: "modified", oldPath: null }];
      h.vcs_file_at = (args) =>
        args.path === path && args.rev === revision ? "const step = 2;\n" : "const step = 1;\n";
      h.vcs_compare_scope = () => ({ repositories: ["/dev/acme-api"], skippedPaths: [], singleFile: true });
    },
    { revision, path },
  );
  await page
    .getByRole("listbox", { name: "Commits" })
    .getByRole("option", { name: /\bCommit 1\b/ })
    .click();
  const files = page.getByRole("tree", { name: "Changed files" });
  await files.getByRole("treeitem", { name: "orders.ts" }).click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByRole("menuitem", { name: /^Show Diff Ctrl\+D$/ })).toBeVisible();

  await page.keyboard.press("Control+d");

  await expect(menu).toBeHidden();
  await expect(page.getByRole("tab", { name: /^orders\.ts/, selected: true })).toBeVisible();
  await expect
    .poll(() => ipcCalls(page, "vcs_file_at"))
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path, rev: revision }),
        expect.objectContaining({ path, rev: parent }),
      ]),
    );
  expect(await ipcCalls(page, "vcs_compare_scope")).toEqual([]);
});

test("a Git Log file's diff opens in the diff window under the modal commit interface", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    h.vcs_commit_files = () => [{ path: "src/orders.ts", kind: "modified", oldPath: null }];
    h.vcs_file_at = () => "const step = 1;\n";
    const w = window as unknown as { diffLaunches: unknown[] };
    w.diffLaunches = [];
    h.window_open_diff = ({ diff }) => {
      w.diffLaunches.push(diff);
      return null;
    };
    const projectModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const settings = structuredClone(useProject.getState().settings ?? {}) as Record<string, Record<string, unknown>>;
    settings.vcs = { ...settings.vcs, commit: { ...(settings.vcs?.commit as object), nonModal: false } };
    useProject.setState({ settings: settings as never });
  });
  await page.getByRole("listbox", { name: "Commits" }).getByRole("option").first().click();
  await page.getByRole("tree", { name: "Changed files" }).getByRole("treeitem", { name: "orders.ts" }).dblclick();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { diffLaunches: { path: string }[] }).diffLaunches))
    .toEqual([expect.objectContaining({ path: expect.stringMatching(/orders\.ts$/) })]);
  await expect(page.getByRole("dialog", { name: /^orders\.ts/ })).toHaveCount(0);
});

test("Not Cherry-Picked Commits dims other rows while keeping unpicked commits readable", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    window.__ipc.handlers.vcs_not_cherry_picked = () => ["0".repeat(40)];
    const logModule = "/src/features/vcs/logStore.ts";
    const { setLogBranches } = await import(/* @vite-ignore */ logModule);
    setLogBranches(["release"]);
  });
  const rows = page.getByRole("listbox", { name: "Commits" });
  const waiting = rows.getByText("Commit 0", { exact: true });
  const picked = rows.getByText("Commit 1", { exact: true });
  const color = await waiting.evaluate((el) => getComputedStyle(el).color);
  await expect(picked).toHaveCSS("color", color);

  const view = page.getByRole("button", { name: "View Options", exact: true });
  const highlight = page.getByRole("menuitemcheckbox", { name: "Not Cherry-Picked Commits" });
  await view.click();
  await expect(highlight).toHaveAttribute("aria-checked", "false");
  await highlight.click();
  await expect(picked).not.toHaveCSS("color", color);
  await expect(waiting).toHaveCSS("color", color);

  await view.click();
  await expect(highlight).toHaveAttribute("aria-checked", "true");
  await highlight.click();
  await expect(picked).toHaveCSS("color", color);
});

test("the Paths filter replaces the repository filter and can be cleared from overflow", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const storeModule = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storeModule);
    const root = "/dev/acme-api";
    const other = "/dev/tools";
    const branch = (name: string) => ({
      name,
      current: true,
      remote: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      lastCommitMs: 0,
      commit: "",
    });
    const handlers = window.__ipc.handlers;
    handlers.vcs_branches = ({ repo }) => [branch(repo === other ? "tools-main" : "api-main")];
    useVcs.setState({ roots: [root, other], branches: [branch("api-main")] });
    handlers.fs_read_dir = ({ path }) =>
      path === root ? [{ name: "api.ts", path: root + "/api.ts", kind: "file", size: 0, mtimeMs: 0 }] : [];
    const log = handlers.vcs_log!;
    handlers.vcs_log = (args) => {
      const { paths } = args.query as { paths?: string[] };
      return log({ ...args, query: { ...(args.query as object), skip: paths?.includes(root + "/api.ts") ? 1 : 0 } });
    };
  });
  await page.setViewportSize({ width: 600, height: 550 });
  const toolbar = page.getByRole("toolbar", { name: "Log filters" });
  const overflow = toolbar.getByRole("button", { name: "More Filters" });
  await overflow.click();
  await page.getByRole("menuitem", { name: "Paths", exact: true }).click();
  const acme = page.getByRole("menuitemcheckbox", { name: "acme-api" });
  await expect(acme).toHaveAttribute("aria-checked", "true");
  await acme.click();
  // The menu stays open on a repository row; Escape closes it before the toolbar is used again.
  await expect(acme).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await overflow.click();
  await page.getByRole("menuitem", { name: "Paths: tools", exact: true }).click();
  await expect(acme).toHaveAttribute("aria-checked", "false");
  await page.getByRole("menuitem", { name: "Select in Tree…" }).click();
  const picker = page.getByRole("dialog", { name: "Filter by Paths" });
  const pathTree = picker.getByRole("tree", { name: "Files and folders" });
  const repo = pathTree.getByRole("checkbox", { name: "acme-api" });
  await expect(repo).toBeVisible();
  const tree = await pathTree.boundingBox();
  const row = await repo.locator("xpath=ancestor::label").boundingBox();
  expect(tree!.x + tree!.width).toBeGreaterThanOrEqual(row!.x + row!.width);
  await repo.check();
  await picker.getByRole("button", { name: "OK" }).click();
  await page.setViewportSize({ width: 1100, height: 720 });
  const branches = page.getByRole("tree", { name: "Branches", exact: true });
  await expect(branches.getByText("api-main", { exact: true })).toBeVisible();
  await expect(branches.getByText("tools-main", { exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 600, height: 550 });

  await overflow.click();
  await page.getByRole("menuitem", { name: /^Paths:/ }).click();
  await page.getByRole("menuitem", { name: "Select in Tree…" }).click();
  await repo.uncheck();
  await repo.locator("xpath=ancestor::*[@data-row]").locator("[data-tree-toggle]").click();
  await picker.getByRole("checkbox", { name: "api.ts" }).check();
  await picker.getByRole("button", { name: "OK" }).click();
  const firstCommit = page.getByRole("listbox", { name: "Commits" }).getByRole("option").first();
  await expect(firstCommit.getByText("Commit 1", { exact: true })).toBeVisible();
  await overflow.click();
  await page.getByRole("menuitem", { name: /^Paths:/ }).click();
  await page.getByRole("menuitem", { name: "All" }).click();
  await expect(firstCommit.getByText("Commit 0", { exact: true })).toBeVisible();

  await overflow.click();
  await page.getByRole("menuitem", { name: "Paths", exact: true }).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "api.ts" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Select…", exact: true }).click();
  await picker.getByRole("textbox", { name: "Paths" }).fill("acme-api/api.ts");
  await picker.getByRole("button", { name: "OK" }).click();
  await expect(firstCommit.getByText("Commit 1", { exact: true })).toBeVisible();
});

test("the Git Log path tree resizes and keeps selected paths reachable in a short window", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1000, height: 720 });
  const longName = "reconcile-invoices-and-export-the-complete-quarterly-settlement-audit.ts";
  await page.evaluate(async (longName) => {
    const logPath = "/src/features/vcs/logStore.ts";
    const optionsPath = "/src/features/vcs/logOptions.ts";
    const { setLogFilters } = await import(/* @vite-ignore */ logPath);
    const { setLogOptions } = await import(/* @vite-ignore */ optionsPath);
    const root = "/dev/acme-api";
    const selected = Array.from({ length: 9 }, (_, i) => `entry-${i + 1}.ts`);
    const entry = (name: string, kind: "dir" | "file") => ({
      name,
      path: `${root}/${name}`,
      kind,
      size: 0,
      mtimeMs: 0,
    });
    window.__ipc.handlers.fs_read_dir = ({ path }) =>
      path === root
        ? [entry("src", "dir"), entry(longName, "file"), ...selected.map((name) => entry(name, "file"))]
        : [];
    setLogOptions({ showBranches: false, showDetails: false });
    setLogFilters({ paths: selected.map((name) => `${root}/${name}`) });
  }, longName);

  const toolbar = page.getByRole("toolbar", { name: "Log filters" });
  const openTree = async () => {
    const filter = toolbar.getByRole("button", { name: /^Paths(:|$)/ });
    // Right after a resize the filter may still move into More Filters.
    const clicked = await filter.click({ timeout: 2000 }).then(
      () => true,
      () => false,
    );
    if (!clicked) {
      await toolbar.getByRole("button", { name: "More Filters" }).click();
      await page.getByRole("menuitem", { name: /^Paths:/ }).click();
    }
    await page.getByRole("menuitem", { name: "Select in Tree…" }).click();
  };
  await openTree();
  const dialog = page.getByRole("dialog", { name: "Filter by Paths" });
  const tree = dialog.getByRole("tree", { name: "Files and folders" });
  const resize = dialog.locator('[class*="_resizeGrip_"]');
  await expect(tree).toBeVisible();
  await expect(resize).toBeVisible();
  await tree.getByRole("treeitem", { name: "acme-api", exact: true }).locator("[data-tree-toggle]").click();
  const folder = tree.getByRole("checkbox", { name: "src", exact: true });
  const file = tree.getByRole("checkbox", { name: longName, exact: true });
  await expect(folder.locator("xpath=ancestor::label").locator("svg")).toHaveCount(1);
  const title = file.locator("xpath=ancestor::label").getByTitle(longName);
  await expect(title).toHaveCSS("font-size", "13px");
  await expect(title).toHaveCSS("text-overflow", "ellipsis");

  const originalTreeHeight = (await tree.boundingBox())!.height;
  const grip = (await resize.boundingBox())!;
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 30, y + 65, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await tree.boundingBox())!.height).toBeGreaterThan(originalTreeHeight + 40);

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.setViewportSize({ width: 420, height: 325 });
  await openTree();
  await tree.getByRole("treeitem", { name: "acme-api", exact: true }).locator("[data-tree-toggle]").click();
  const selected = dialog.getByRole("group", { name: "Selected paths" });
  await expect(selected).toBeVisible();
  await expect.poll(() => selected.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeGreaterThan(1);
  await expect
    .poll(() => dialog.locator("[data-dialog-body]").evaluate((node) => node.scrollHeight - node.clientHeight))
    .toBeLessThanOrEqual(1);
  await expect.poll(() => title.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeGreaterThan(1);
  const removed = selected.getByRole("checkbox", { name: "acme-api/entry-9.ts", exact: true });
  await removed.click();
  await expect(removed).toHaveCount(0);
  await file.check();
  await expect(selected.getByRole("checkbox", { name: `acme-api/${longName}`, exact: true })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "OK" })).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(dialog).toBeHidden();
  const applied = await page.evaluate(async () => {
    const path = "/src/features/vcs/logStore.ts";
    const { useGitLog } = await import(/* @vite-ignore */ path);
    return useGitLog.getState().filters.paths;
  });
  expect(applied).toContain(`/dev/acme-api/${longName}`);
  expect(applied).not.toContain("/dev/acme-api/entry-9.ts");
});

test("Git Log keeps Paths visible at desktop width and searches repositories across many roots", async ({
  workbench: page,
}) => {
  const names = [
    "acme-api",
    "acme-web",
    "acme-worker",
    "acme-docs",
    "acme-cli",
    "acme-sdk",
    "acme-mobile",
    "acme-desktop",
    "acme-admin",
    "acme-billing",
    "acme-search",
    "acme-analytics",
    "acme-slack",
    "acme-perf",
    "acme-oauth",
    "acme-sync",
    "acme-gateway",
    "acme-infra",
  ];
  await page.evaluate(async (names) => {
    const storeModule = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storeModule);
    const roots = names.map((n) => `/dev/${n}`);
    const branch = (name: string) => ({
      name,
      current: true,
      remote: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      lastCommitMs: 0,
      commit: "",
    });
    window.__ipc.handlers.vcs_branches = ({ repo }) => [branch(`${String(repo).split("/").pop()}-main`)];
    useVcs.setState({ roots, branches: [branch("acme-api-main")] });
  }, names);

  await page.setViewportSize({ width: 1280, height: 720 });
  const toolbar = page.getByRole("toolbar", { name: "Log filters" });
  const pathsButton = toolbar.getByRole("button", { name: "Paths", exact: true });
  await expect(pathsButton).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "More Filters" })).toHaveCount(0);

  await pathsButton.click();
  const menu = page.getByRole("menu", { name: "Filter by Paths" });
  const search = page.getByRole("textbox", { name: "Search repositories" });
  await expect(search).toBeFocused();

  // Select None stays pinned in view even when 18 repositories scroll.
  const selectNone = menu.getByRole("menuitem", { name: "Select None", exact: true });
  await expect(selectNone).toBeInViewport({ ratio: 1 });
  await selectNone.click();
  await expect(selectNone).toHaveCount(0);

  // Pick two repositories via search without closing the popup.
  await search.fill("slack");
  await expect(menu.getByRole("menuitemcheckbox", { name: "acme-slack" })).toBeVisible();
  await expect(menu.getByRole("menuitemcheckbox", { name: "acme-api" })).toHaveCount(0);
  await search.press("Enter");
  await expect(menu.getByRole("menuitemcheckbox", { name: "acme-slack" })).toHaveAttribute("aria-checked", "true");

  await search.fill("perf");
  await expect(menu.getByRole("menuitemcheckbox", { name: "acme-perf" })).toBeVisible();
  await search.press("Enter");
  await expect(menu.getByRole("menuitemcheckbox", { name: "acme-perf" })).toHaveAttribute("aria-checked", "true");

  // All stays pinned at the bottom too.
  await expect(menu.getByRole("menuitem", { name: "All", exact: true })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  const branches = page.getByRole("tree", { name: "Branches", exact: true });
  await expect(branches.getByText("acme-slack-main", { exact: true })).toBeVisible();
  await expect(branches.getByText("acme-perf-main", { exact: true })).toBeVisible();
  await expect(branches.getByText("acme-api-main", { exact: true })).toHaveCount(0);

  // When the active multi-repo chip overflows a narrower pane, More Filters stays highlighted and lists it.
  await page.setViewportSize({ width: 1440, height: 760 });
  const overflow = toolbar.getByRole("button", { name: "More Filters", exact: true });
  await expect(overflow).toBeVisible();
  await overflow.click();
  await expect(page.getByRole("menuitem", { name: "Paths: acme-slack, acme-perf", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  // With a typical full-width commit pane (~780px), the active multi-repo Paths chip stays on the bar too.
  await page.setViewportSize({ width: 1680, height: 760 });
  await expect(toolbar.getByRole("button", { name: "Paths: acme-slack, acme-perf", exact: true })).toBeVisible();
});

test("Tab and Shift+Tab move between the Git Log panes without changing the selection", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    window.__ipc.handlers.vcs_commit_files = () => [{ path: "src/orders.ts", kind: "modified", oldPath: null }];
    const options = "/src/features/vcs/logOptions.ts";
    const { setLogOptions } = await import(/* @vite-ignore */ options);
    setLogOptions({ showBranches: true, showDetails: true });
  });
  const branches = page.getByRole("tree", { name: "Branches", exact: true });
  const commits = page.getByRole("listbox", { name: "Commits" });
  const files = page.getByRole("tree", { name: "Changed files" });
  const row = commits.getByRole("option").nth(1);
  await row.click();
  const file = files.getByRole("treeitem", { name: "orders.ts" });
  await file.click();
  await page.getByRole("textbox", { name: "Filter branches and tags" }).press("Tab");
  await expect(branches).toBeFocused();
  for (const pane of [commits, files]) {
    await page.keyboard.press("Tab");
    await expect(pane).toBeFocused();
    await expect(pane).toHaveCSS("outline-style", "solid");
  }
  for (const pane of [commits, branches]) {
    await page.keyboard.press("Shift+Tab");
    await expect(pane).toBeFocused();
  }
  await expect(row).toHaveAttribute("aria-selected", "true");
  await expect(file).toHaveAttribute("aria-selected", "true");
  await page.evaluate(async () => {
    const options = "/src/features/vcs/logOptions.ts";
    const { setLogOptions } = await import(/* @vite-ignore */ options);
    setLogOptions({ showBranches: false });
  });
  await expect(branches).toHaveCount(0);
  await commits.press("Tab");
  await expect(files).toBeFocused();
});

test("Branch and User › Select… open a popup under the filter that applies only on OK", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1220, height: 760 });
  await page.evaluate(async () => {
    const optionsModule = "/src/features/vcs/logOptions.ts";
    const { setLogOptions } = await import(/* @vite-ignore */ optionsModule);
    setLogOptions({ showBranches: false, showDetails: false });
    window.__ipc.handlers.vcs_log_users = () =>
      Array.from({ length: 40 }, (_, i) => `Author ${String(i).padStart(2, "0")} <a${i}@example.com>`);
  });
  const filters = () =>
    page.evaluate(async () => {
      const module = "/src/features/vcs/logStore.ts";
      const { useGitLog } = await import(/* @vite-ignore */ module);
      const { authors, branches } = useGitLog.getState().filters;
      return { authors, branches };
    });
  const toolbar = page.getByRole("toolbar", { name: "Log filters" });

  const open = async (kind: "Branch" | "User") => {
    const button = toolbar.getByRole("button", { name: new RegExp(`^${kind}(:|$)`) });
    await button.click();
    if (kind === "Branch") await page.getByRole("button", { name: "Select…", exact: true }).click();
    else await page.getByRole("menuitem", { name: "Select…", exact: true }).click();
    const popup = page.getByRole("dialog", { name: `Filter by ${kind}`, exact: true });
    await expect(popup.getByRole("textbox", { name: "Filter", exact: true })).toBeFocused();
    return { button, popup };
  };
  const expectInWindow = async (popup: Locator) => {
    await expect(popup).toBeInViewport({ ratio: 1 });
    await expect(popup.getByRole("button", { name: "OK", exact: true })).toBeInViewport({ ratio: 1 });
  };

  for (const kind of ["Branch", "User"] as const) {
    const before = await filters();
    for (const dismiss of ["Escape", "Cancel", "outside", "filter button"]) {
      const { button, popup } = await open(kind);
      const box = (await popup.boundingBox())!;
      const anchor = (await button.boundingBox())!;
      // Below the filter, or above it when the Log sits too low, like the Date menu.
      const gap = Math.min(Math.abs(box.y - anchor.y - anchor.height), Math.abs(anchor.y - box.y - box.height));
      // The popup lands on a fractional offset: allow for subpixel rounding.
      expect(gap).toBeLessThanOrEqual(6.5);
      expect(Math.abs(box.x - anchor.x)).toBeLessThanOrEqual(1);
      await popup.getByRole("checkbox").first().check();
      if (dismiss === "Escape") await page.keyboard.press("Escape");
      else if (dismiss === "Cancel") await popup.getByRole("button", { name: "Cancel" }).click();
      else if (dismiss === "outside") await page.mouse.click(4, 4);
      else await button.click();
      await expect(popup).toHaveCount(0);
      if (dismiss === "Escape" || dismiss === "Cancel") await expect(button).toBeFocused();
      expect(await filters()).toEqual(before);
    }
  }

  // One value, applied with Enter from the filter field.
  const one = await open("User");
  await one.popup.getByRole("textbox", { name: "Filter", exact: true }).fill("author 05");
  await expect(one.popup.getByRole("checkbox")).toHaveCount(1);
  await one.popup.getByRole("checkbox").check();
  await one.popup.getByRole("textbox", { name: "Filter", exact: true }).press("Enter");
  await expect.poll(async () => (await filters()).authors).toEqual(["Author 05 <a5@example.com>"]);
  await expect(one.popup).toHaveCount(0);

  // Several values, one typed by hand, applied with OK.
  const many = await open("User");
  await many.popup.getByRole("checkbox", { name: "Author 07 <a7@example.com>" }).check();
  await many.popup.getByRole("textbox", { name: /^Other names or emails/ }).fill("someone@example.com");
  await many.popup.getByRole("button", { name: "OK" }).click();
  await expect
    .poll(async () => (await filters()).authors)
    .toEqual(["Author 05 <a5@example.com>", "Author 07 <a7@example.com>", "someone@example.com"]);

  // A small window: the popup stays inside it and only the list scrolls.
  await page.setViewportSize({ width: 400, height: 500 });
  await toolbar.getByRole("button", { name: "More Filters" }).click();
  await page.getByRole("menuitem", { name: /^User/ }).click();
  await page.getByRole("menuitem", { name: "Select…", exact: true }).click();
  await expectInWindow(page.getByRole("dialog", { name: "Filter by User" }));
});
