import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("revision comparisons reuse the editor tab and preview committed changes beside the tree", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  const repo = "/dev/acme-api";
  const left = "a".repeat(40);
  const right = "b".repeat(40);
  const comparison = { repository: repo, left, right, leftLabel: "Merge base", rightLabel: "Current HEAD" };
  await page.evaluate(
    ({ repo, left, right }) => {
      const h = window.__ipc.handlers;
      h.window_open_comparison = () => null;
      h.cancel_request = () => null;
      h.vcs_compare_revisions = () => [
        { path: "new.txt", oldPath: "old.txt", kind: "renamed" },
        { path: "removed.txt", oldPath: null, kind: "deleted" },
      ];
      h.vcs_comparison_file_at = ({ repo: requestedRepo, path, rev, kind }) => {
        if (requestedRepo !== repo) throw new Error("Unexpected comparison repository");
        if (kind === "mode") return "100644";
        if (path === `${repo}/old.txt` && rev === left) return "before the rename\n";
        if (path === `${repo}/new.txt` && rev === right) return "after the rename\n";
        if (path === `${repo}/removed.txt` && rev === left) return "removed from HEAD\n";
        throw { kind: "invalidInput", message: "Unexpected revision file read", detail: null };
      };
      h.vcs_diff_entries = ({ entries }) => (entries as unknown[]).map(() => ({ mode: "100644", gitlink: null }));
    },
    { repo, left, right },
  );

  const open = (request: typeof comparison) =>
    page.evaluate(async (request) => {
      const storeModule = "/src/features/vcs/store.ts";
      const serviceModule = "/src/workbench/gitActions.ts";
      const { useVcs } = await import(/* @vite-ignore */ storeModule);
      const { openRevisionComparison } = await import(/* @vite-ignore */ serviceModule);
      const repo = request.repository;
      useVcs.setState({ available: true, root: repo, repo, roots: [repo] });
      await openRevisionComparison(request, "editor");
    }, request);
  const compared = async () => {
    const [calls, cancellations] = await Promise.all([
      ipcCalls(page, "vcs_compare_revisions"),
      ipcCalls(page, "cancel_request"),
    ]);
    const cancelled = new Set(cancellations.map(({ id }) => id));
    return calls.filter(({ request }) => !cancelled.has(request));
  };

  await open(comparison);
  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  const tab = tabs.getByRole("tab", { name: /Merge base.*Current HEAD/ });
  await expect(tab).toBeVisible();
  await expect.poll(compared).toMatchObject([{ repo, from: left, to: right }]);
  const files = page.getByRole("tree", { name: "Changed files" });
  await files.getByText("new.txt", { exact: true }).click();
  const diff = page.locator(".cm-content");
  await expect(diff.filter({ hasText: "before the rename" })).toBeVisible();
  await expect(diff.filter({ hasText: "after the rename" })).toBeVisible();
  const afterRename = diff.filter({ hasText: "after the rename" });
  const splitLayout = async () => {
    const treeBounds = await files.boundingBox();
    const diffBounds = await afterRename.boundingBox();
    if (!treeBounds || !diffBounds) return null;
    return {
      beside: diffBounds.x >= treeBounds.x + treeBounds.width,
      below: diffBounds.y >= treeBounds.y + treeBounds.height,
    };
  };
  await expect.poll(splitLayout).toMatchObject({ beside: true });
  await page.setViewportSize({ width: 740, height: 660 });
  await expect.poll(splitLayout).toMatchObject({ below: true });
  await page.setViewportSize({ width: 1400, height: 900 });

  await files.getByText("removed.txt", { exact: true }).click();
  await expect(diff.filter({ hasText: "removed from HEAD" })).toBeVisible();
  await expect(files).toBeVisible();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await open(comparison);
  await expect(tab).toHaveCount(1);
  await expect(diff.filter({ hasText: "removed from HEAD" })).toBeVisible();
  expect(await ipcCalls(page, "window_open_comparison")).toEqual([]);

  await open({ ...comparison, left: right, right: left, leftLabel: "Current HEAD", rightLabel: "Merge base" });
  const reverse = tabs.getByRole("tab", { name: /Current HEAD.*Merge base/ });
  await expect(reverse).toHaveAttribute("aria-selected", "true");
  await expect.poll(compared).toMatchObject([
    { repo, from: left, to: right },
    { repo, from: right, to: left },
  ]);
  await expect(tab).toHaveCount(1);
  await open(comparison);
  await expect(tab).toHaveAttribute("aria-selected", "true");
});
