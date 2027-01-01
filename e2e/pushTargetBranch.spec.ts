/**
 * Push dialog: the target branch field completes what is typed from the branches the
 * chosen remote already has, so an existing remote branch need not be spelled out in
 * full. Git is stubbed at the IPC layer.
 */
import type { Page } from "@playwright/test";
import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const HUGE = `feature/wrap-${"x".repeat(140)}`;

const OUTGOING = "Apply order-level discounts before calculating checkout taxes";

async function openPushDialog(
  page: Page,
  {
    outgoing = false,
    multi = false,
    keyboard = false,
    remote = "origin",
    tracked = true,
    sourceBranch = "",
    second = "billing-and-refunds",
    upToDate = [] as string[],
    pushArgs = undefined as Record<string, unknown> | undefined,
  } = {},
) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, outgoing, multi, keyboard, remote, tracked, sourceBranch, second, subject, upToDate, pushArgs }) => {
      const h = window.__ipc.handlers;
      const head =
        sourceBranch || (multi ? "feature/refine-checkout-pricing-and-order-summary-for-regional-release" : "main");
      const roots = multi ? [root, `${root}/${second}`] : [root];
      h.vcs_roots = () => roots.map((root) => ({ root, operation: null, head, headCommit: "1111111" }));
      const pending = (repo: unknown) => outgoing && !upToDate.includes(repo as string);
      h.vcs_branch_info = ({ repo }) => ({
        head,
        headCommit: "1111111",
        upstream: tracked ? `${remote}/${head}` : null,
        ahead: pending(repo) ? 1 : 0,
        behind: 0,
        operation: null,
      });
      h.vcs_status = () => [];
      h.vcs_log = ({ repo }) =>
        pending(repo)
          ? [
              {
                id: "2222222",
                shortId: "2222222",
                parents: ["1111111"],
                summary: subject,
                message: subject + "\n\nKeep the new totals consistent with receipts.",
                author: "Sam Rivera",
                email: "sam@example.com",
                timeMs: 1795100000000,
              },
            ]
          : [];
      h.vcs_commit_files = () => [{ path: "checkout.ts", oldPath: null, kind: "modified" }];
      h.vcs_has_hook = () => false;
      h.vcs_remotes = () => [{ name: remote, url: "git@example.com:acme/api.git" }];
      h.vcs_remote = () => null;
      h.vcs_push_target_choices = () => ({ branch: head, destination: null, destinations: [] });
      const branch = (name: string, remote: boolean, upstream: string | null = null) => ({
        name,
        remote,
        current: !remote,
        upstream,
        ahead: 0,
        behind: 0,
        lastCommitMs: 0,
      });
      h.vcs_branches = () => [
        branch("main", false, "origin/main"),
        branch("feature/login", false),
        branch("origin/main", true),
        branch("origin/feature/login", true),
        branch("origin/fix/error-auth", true),
        branch("origin/feature/PLATFORM-12345-order-history-export", true),
        branch(`origin/feature/wrap-${"x".repeat(140)}`, true),
      ];
      const vcsModule = "/src/features/vcs/store.ts";
      const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
      useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
      await refreshNow();
      if (keyboard) return;
      const actionsModule = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ actionsModule);
      void executeAction("vcs.push", pushArgs);
    },
    {
      root: ROOT,
      outgoing,
      multi,
      keyboard,
      remote,
      tracked,
      sourceBranch,
      second,
      subject: OUTGOING,
      upToDate,
      pushArgs,
    },
  );
  if (keyboard) await page.keyboard.press("Meta+Shift+k");
  const dialog = page.getByRole("dialog", { name: /Push/ });
  const input = multi
    ? dialog.getByRole("combobox", { name: "Target branch of acme-api" })
    : dialog.getByRole("combobox", { name: "Target branch" });
  await expect(input).toBeVisible();
  return { dialog, input };
}

for (const multi of [false, true]) {
  for (const focusCommits of [false, true]) {
    const repositories = multi ? "multiple repositories" : "one repository";
    const focus = focusCommits ? "with the commit list focused" : "without clicking the dialog";
    test(`Cmd+Enter confirms Push for ${repositories} ${focus}`, async ({ workbench: page }) => {
      const editor = await openFromTree(page, "build.gradle.kts");
      await editor.locator(".cm-content").focus();
      const { dialog } = await openPushDialog(page, { outgoing: true, multi, keyboard: true });
      await expect(dialog.getByRole("button", { name: "Push", exact: true })).toBeEnabled();
      if (focusCommits) {
        const commits = dialog.getByRole(multi ? "tree" : "listbox", { name: "Outgoing commits" });
        await commits.getByText(multi ? "acme-api" : OUTGOING, { exact: true }).click();
        await expect(commits).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(dialog).toBeVisible();
      }
      await page.keyboard.press("Meta+Enter");
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => ipcCalls(page, "vcs_remote")).toHaveLength(multi ? 2 : 1);
      await expect(editor.locator(".cm-content")).toBeFocused();
    });
  }
}

for (const multi of [false, true]) {
  const repositories = multi ? "multiple repositories" : "one repository";
  test(`Cmd+Shift+K focuses Push once it is enabled for ${repositories}, and Enter pushes`, async ({
    workbench: page,
  }) => {
    const editor = await openFromTree(page, "build.gradle.kts");
    await editor.locator(".cm-content").focus();
    const { dialog } = await openPushDialog(page, { outgoing: true, multi, keyboard: true });
    await expect(dialog.getByRole("button", { name: "Push", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => ipcCalls(page, "vcs_remote")).toHaveLength(multi ? 2 : 1);
  });
}

test("Cmd+Enter cannot confirm Push with an invalid target branch", async ({ workbench: page }) => {
  const { dialog, input } = await openPushDialog(page);
  await input.fill("invalid..branch");
  await expect(input).toHaveValue("invalid..branch");
  await expect(dialog.getByRole("button", { name: "Push", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).focus();
  await page.keyboard.press("Meta+Enter");
  await expect(dialog).toBeVisible();
  expect(await ipcCalls(page, "vcs_remote")).toEqual([]);
});

test("typing part of a remote branch name lists the matching branches", async ({ workbench: page }) => {
  const { input } = await openPushDialog(page);
  await input.fill("fo");
  const list = page.getByRole("listbox", { name: "Remote branches" });
  await expect(list).toBeVisible();
  // A contiguous match ("platFOrm") first, then the looser ones in their order.
  await expect(list.getByRole("option")).toHaveText([
    "feature/PLATFORM-12345-order-history-export",
    "feature/login",
    "fix/error-auth",
  ]);
});

test("picking a branch from the list fills the field in", async ({ workbench: page }) => {
  const { input } = await openPushDialog(page);
  await input.fill("error");
  await page.getByRole("option", { name: "fix/error-auth" }).click();
  await expect(input).toHaveValue("fix/error-auth");
  await expect(page.getByRole("listbox", { name: "Remote branches" })).toHaveCount(0);
});

test("a name the remote does not have stays usable as free text", async ({ workbench: page }) => {
  const { input } = await openPushDialog(page);
  await input.fill("release/3.0");
  await expect(page.getByText("No matching remote branches")).toBeVisible();
  await expect(input).toHaveValue("release/3.0");
});

test("a long branch name widens the list instead of being cut off", async ({ workbench: page }) => {
  const { input } = await openPushDialog(page);
  await input.fill("PLATFORM");
  const list = page.getByRole("listbox", { name: "Remote branches" });
  await expect(list).toBeVisible();
  const option = list.getByRole("option", { name: "feature/PLATFORM-12345-order-history-export" });
  await expect(option).toBeVisible();
  // The popup grew past the field's 220px, and the row shows its whole name.
  expect((await list.boundingBox())!.width).toBeGreaterThan(220);
  expect(
    await option.evaluate((el) => {
      const name = el.querySelector('[class*="targetName"]');
      return name ? name.scrollWidth > name.clientWidth + 1 : true;
    }),
  ).toBe(false);
});

test("an extremely long name is capped and keeps the full text as a tooltip", async ({ workbench: page }) => {
  const { input } = await openPushDialog(page);
  await input.fill("wrap");
  const list = page.getByRole("listbox", { name: "Remote branches" });
  await expect(list).toBeVisible();
  const option = list.getByRole("option", { name: HUGE });
  // The name is cut off, so the row carries it as a tooltip.
  await expect(option.getByTitle(HUGE)).toHaveCount(1);
  expect((await list.boundingBox())!.width).toBeLessThanOrEqual(640);
  expect(
    await option.evaluate((el) => {
      const name = el.querySelector('[class*="targetName"]');
      return name ? name.scrollWidth > name.clientWidth : false;
    }),
  ).toBe(true);
});

test("Escape closes the list but keeps the dialog", async ({ workbench: page }) => {
  const { dialog, input } = await openPushDialog(page);
  await input.fill("f");
  await expect(page.getByRole("listbox", { name: "Remote branches" })).toBeVisible();
  await input.press("Escape");
  await expect(page.getByRole("listbox", { name: "Remote branches" })).toHaveCount(0);
  await expect(dialog).toBeVisible();
});

test("Push keeps commit subjects and changed files readable in a narrow window", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1140, height: 760 });
  const { dialog, input } = await openPushDialog(page, { outgoing: true });
  const outgoing = dialog.getByRole("listbox", { name: "Outgoing commits" });
  const files = dialog.getByRole("tree", { name: "Changed files" });
  const commit = outgoing.getByRole("option", { name: new RegExp(OUTGOING) });
  await commit.click();
  await expect(files.getByText("checkout.ts")).toBeVisible();
  const filesBelowCommits = async () => {
    const [list, tree] = await Promise.all([outgoing.boundingBox(), files.boundingBox()]);
    return !!list && !!tree && tree.y >= list.y + list.height;
  };
  await expect.poll(filesBelowCommits).toBe(false);

  await page.setViewportSize({ width: 540, height: 630 });
  await expect.poll(filesBelowCommits).toBe(true);
  await expect(commit).toHaveAttribute("aria-selected", "true");
  const subject = commit.getByText(OUTGOING, { exact: true });
  await expect(subject).toHaveAttribute("title", /Sam Rivera/);
  await expect.poll(() => subject.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(input).toHaveValue("main");
  await expect(dialog.getByRole("button", { name: "Push", exact: true })).toBeInViewport();
  const details = dialog.getByRole("region", { name: "Commit details" });
  await page.evaluate(async () => {
    const project = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ project);
    const { settings } = useProject.getState();
    useProject.setState({
      settings: {
        ...settings,
        editor: { ...settings?.editor, fontFamily: "Consolas", fontSize: 18, fontWeight: 400, boldFontWeight: 700 },
      },
    });
  });
  const messageSubject = details.getByText(OUTGOING, { exact: true });
  const messageBody = details.getByText("Keep the new totals consistent with receipts.", { exact: true });
  await expect(messageSubject).toHaveCSS("font-weight", "700");
  await expect(messageBody).toHaveCSS("font-weight", "400");
  await expect(messageSubject).toHaveCSS("font-size", "18px");
  await expect(messageBody).toHaveCSS("font-size", "18px");
  await expect(messageBody).toHaveCSS("font-family", /Consolas/);
  const metadata = details.getByText(/Sam Rivera <sam@example\.com>/);
  await expect(metadata).toHaveCSS("font-size", "12px");
  await metadata.scrollIntoViewIfNeeded();
  await expect(metadata).toBeInViewport();
  expect(await details.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect
    .poll(async () => {
      const [tree, message] = await Promise.all([files.boundingBox(), details.boundingBox()]);
      return !!tree && !!message && message.y >= tree.y + tree.height;
    })
    .toBe(true);
});

test("the multi-repository Push dialog selects the current repository and shows its files", async ({
  workbench: page,
}) => {
  const { dialog } = await openPushDialog(page, { outgoing: true, multi: true });
  const commits = dialog.getByRole("tree", { name: "Outgoing commits" });
  const first = commits.getByRole("treeitem", { name: /acme-api/ });
  const second = commits.getByRole("treeitem", { name: /billing-and-refunds/ });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("tree", { name: "Changed files" }).getByText("checkout.ts")).toBeVisible();
  await expect(commits).not.toBeFocused();

  // The keyboard walks on from the preselected row, and a row the user picks stays picked.
  await commits.focus();
  await page.keyboard.press("ArrowDown");
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(first).not.toHaveAttribute("aria-selected", "true");
});

test("Push for the whole project selects the current repository even when it is up to date", async ({
  workbench: page,
}) => {
  const { dialog } = await openPushDialog(page, { outgoing: true, multi: true, upToDate: [ROOT] });
  const commits = dialog.getByRole("tree", { name: "Outgoing commits" });
  await expect(commits.getByRole("treeitem", { name: /acme-api/ })).toHaveAttribute("aria-selected", "true");
  await expect(commits.getByRole("treeitem", { name: /billing-and-refunds/ })).toHaveAttribute(
    "aria-selected",
    "false",
  );
  await expect(dialog.getByRole("tree", { name: "Changed files" })).toHaveCount(0);
});

test("Push for chosen repositories selects one with commits to push, skipping an up-to-date one", async ({
  workbench: page,
}) => {
  const { dialog } = await openPushDialog(page, {
    outgoing: true,
    multi: true,
    upToDate: [ROOT],
    pushArgs: { repositories: [ROOT, `${ROOT}/billing-and-refunds`] },
  });
  const commits = dialog.getByRole("tree", { name: "Outgoing commits" });
  await expect(commits.getByRole("treeitem", { name: /billing-and-refunds/ })).toHaveAttribute("aria-selected", "true");
  await expect(commits.getByRole("treeitem", { name: /acme-api/ })).toHaveAttribute("aria-selected", "false");
  await expect(dialog.getByRole("tree", { name: "Changed files" }).getByText("checkout.ts")).toBeVisible();
});

test("Push… for one repository of several selects its row", async ({ workbench: page }) => {
  const { dialog } = await openPushDialog(page, { outgoing: true, multi: true, pushArgs: { repo: ROOT } });
  await expect(dialog).toHaveAccessibleName("Push Commits to acme-api");
  const commits = dialog.getByRole("tree", { name: "Outgoing commits" });
  await expect(commits.getByRole("treeitem", { name: /acme-api/ })).toHaveAttribute("aria-selected", "true");
});

test("Push for chosen repositories selects no row when nothing is outgoing", async ({ workbench: page }) => {
  const { dialog } = await openPushDialog(page, {
    multi: true,
    pushArgs: { repositories: [ROOT, `${ROOT}/billing-and-refunds`] },
  });
  const commits = dialog.getByRole("tree", { name: "Outgoing commits" });
  await expect(commits.getByRole("treeitem")).toHaveCount(2);
  await expect(commits.locator('[aria-selected="true"]')).toHaveCount(0);
});

test("a multi-repository Push row shows each repository name and remote in full", async ({ workbench: page }) => {
  const { dialog } = await openPushDialog(page, { outgoing: true, multi: true });
  for (const name of ["acme-api", "billing-and-refunds"]) {
    const row = dialog.getByRole("treeitem").filter({ has: page.getByRole("checkbox", { name, exact: true }) });
    const remote = row.getByRole("button", { name: `Remote of ${name}` });
    await expect(remote).toHaveText("origin");
    for (const part of [row.getByTitle(name, { exact: true }), remote]) {
      // Nothing inside is cut off with an ellipsis.
      await expect
        .poll(() =>
          part.evaluate((el) =>
            [el, ...el.querySelectorAll("*")].every(
              (node) => !(node instanceof HTMLElement) || node.scrollWidth <= node.clientWidth + 1,
            ),
          ),
        )
        .toBe(true);
    }
  }
});

test("a long repository name stays in full and the source branch gives way", async ({ workbench: page }) => {
  const name = "checkout-service-api-gateway-americas";
  const { dialog } = await openPushDialog(page, { outgoing: true, multi: true, second: name });
  const row = dialog.getByRole("treeitem").filter({ has: page.getByRole("checkbox", { name, exact: true }) });
  const source = row.getByTitle("feature/refine-checkout-pricing-and-order-summary-for-regional-release", {
    exact: true,
  });
  await expect.poll(async () => (await source.boundingBox())?.width ?? 0).toBeGreaterThan(30);
  await expect
    .poll(() =>
      row.getByTitle(name, { exact: true }).evaluate((el) => {
        // scrollWidth rounds, and WebKit already cuts a name that is a fraction of a pixel short.
        const text = document.createRange();
        text.selectNodeContents(el);
        return el.getBoundingClientRect().width + 0.001 >= text.getBoundingClientRect().width;
      }),
    )
    .toBe(true);
});

test("in a narrow window a long repository name and its source branch both keep some text", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 475, height: 900 });
  const name = "checkout-service-api-gateway-americas";
  const { dialog } = await openPushDialog(page, { outgoing: true, multi: true, second: name });
  const row = dialog.getByRole("treeitem").filter({ has: page.getByRole("checkbox", { name, exact: true }) });
  for (const part of [
    row.getByTitle(name, { exact: true }),
    row.getByTitle("feature/refine-checkout-pricing-and-order-summary-for-regional-release", { exact: true }),
  ]) {
    await expect.poll(async () => (await part.boundingBox())?.width ?? 0).toBeGreaterThan(30);
  }
  const field = dialog.getByRole("combobox", { name: `Target branch of ${name}` });
  await expect
    .poll(() =>
      field.evaluate((target) => {
        const row = target.closest('[role="treeitem"]')!.getBoundingClientRect();
        const bounds = target.getBoundingClientRect();
        return bounds.width >= 42 && bounds.left >= row.left && bounds.right <= row.right;
      }),
    )
    .toBe(true);
});

test("with the rows pane dragged to its minimum, the repository names keep some text", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.evaluate(() =>
    localStorage.setItem("openidea.vcs.multiPushSides", JSON.stringify({ commits: 5, changes: 95 })),
  );
  const { dialog } = await openPushDialog(page, {
    outgoing: true,
    multi: true,
    tracked: false,
    sourceBranch: "feature/order-history-export",
  });
  for (const name of ["acme-api", "billing-and-refunds"]) {
    const label = dialog
      .getByRole("treeitem")
      .filter({ has: page.getByRole("checkbox", { name, exact: true }) })
      .getByTitle(name, { exact: true });
    await expect.poll(async () => (await label.boundingBox())?.width ?? 0).toBeGreaterThan(24);
  }
});

test("a long remote name gives way before the target branch field leaves the row", async ({ workbench: page }) => {
  for (const width of [1400, 475]) {
    await page.setViewportSize({ width, height: 900 });
    const { dialog } = await openPushDialog(page, {
      outgoing: true,
      multi: true,
      remote: "enterprise-upstream-mirror",
    });
    for (const name of ["acme-api", "billing-and-refunds"]) {
      const field = dialog.getByRole("combobox", { name: `Target branch of ${name}` });
      await expect
        .poll(() =>
          field.evaluate((target) => {
            const row = target.closest('[role="treeitem"]')!.getBoundingClientRect();
            const bounds = target.getBoundingClientRect();
            return bounds.width >= 42 && bounds.left >= row.left && bounds.right <= row.right;
          }),
        )
        .toBe(true);
    }
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
  }
});

test("in a narrow window the remote keeps its name", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 475, height: 900 });
  const { dialog } = await openPushDialog(page, { outgoing: true, multi: true });
  for (const name of ["acme-api", "billing-and-refunds"]) {
    const remote = dialog.getByRole("button", { name: `Remote of ${name}` });
    await expect
      .poll(() =>
        remote.evaluate((el) =>
          [el, ...el.querySelectorAll("*")].every(
            (node) => !(node instanceof HTMLElement) || node.scrollWidth <= node.clientWidth + 1,
          ),
        ),
      )
      .toBe(true);
  }
});

test("a multi-repository Push row of a new branch marks it New and keeps the repository and remote names in full", async ({
  workbench: page,
}) => {
  const { dialog } = await openPushDialog(page, {
    outgoing: true,
    multi: true,
    tracked: false,
    sourceBranch: "feature/order-history-export",
  });
  for (const name of ["acme-api", "billing-and-refunds"]) {
    const row = dialog.getByRole("treeitem").filter({ has: page.getByRole("checkbox", { name, exact: true }) });
    const hint = row.getByTitle("new remote branch", { exact: true });
    await expect(hint).toHaveText("New");
    for (const part of [
      row.getByTitle(name, { exact: true }),
      row.getByRole("button", { name: `Remote of ${name}` }),
      hint,
    ]) {
      await expect
        .poll(() =>
          part.evaluate((el) =>
            [el, ...el.querySelectorAll("*")].every(
              (node) => !(node instanceof HTMLElement) || node.scrollWidth <= node.clientWidth + 1,
            ),
          ),
        )
        .toBe(true);
    }
    const field = row.getByRole("combobox", { name: `Target branch of ${name}` });
    await expect.poll(async () => (await field.boundingBox())?.width ?? 0).toBeGreaterThan(42);
  }
});

test("Push keeps per-repository targets editable with long source branches", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 475, height: 620 });
  const { dialog, input } = await openPushDialog(page, { outgoing: true, multi: true });
  const other = dialog.getByRole("combobox", { name: "Target branch of billing-and-refunds" });
  for (const field of [input, other]) {
    await expect
      .poll(() =>
        field.evaluate((target) => {
          const row = target.closest('[role="treeitem"]')!.getBoundingClientRect();
          const bounds = target.getBoundingClientRect();
          return bounds.width >= 42 && bounds.left >= row.left && bounds.right <= row.right;
        }),
      )
      .toBe(true);
  }
  await input.fill("release/checkout");
  await expect(input).toHaveValue("release/checkout");
  await expect(other).toHaveValue(/^feature\//);
  await expect(dialog.getByRole("checkbox", { name: "acme-api" })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "Push tags:" })).toBeInViewport();
});

test("selecting a completion in a repository row keeps the Push dialog open", async ({ workbench: page }) => {
  const { dialog, input } = await openPushDialog(page, { multi: true });
  const other = dialog.getByRole("combobox", { name: "Target branch of billing-and-refunds" });
  const otherTarget = await other.inputValue();
  await input.fill("error");
  await expect(page.getByRole("option", { name: "fix/error-auth" })).toBeVisible();
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(input).toHaveValue("fix/error-auth");
  await expect(other).toHaveValue(otherTarget);
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Remote branches" })).toHaveCount(0);
});
