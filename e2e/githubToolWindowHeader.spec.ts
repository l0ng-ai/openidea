import type { Page } from "@playwright/test";
import type { GhProjectAccountStatus } from "../src/bindings";
import { expect, stubDesktop, test } from "./fixtures";

const LOGIN = "octo-reviewer";
const REPO = "acme-feeds";

/** A connected GitHub repository with two accounts, so the header shows the account badge. */
async function stubGithub(page: Page) {
  await stubDesktop(page);
  await page.evaluate(
    ({ login, repo }) => {
      const status: GhProjectAccountStatus = {
        ghInstalled: true,
        accounts: [
          { login, active: true },
          { login: "l0ng-work", active: false },
        ],
        configuredAccount: "",
        effectiveAccount: login,
        suggestedAccount: null,
      };
      const nameWithOwner = `acme/${repo}`;
      const url = `https://github.com/${nameWithOwner}`;
      Object.assign(window.__ipc.handlers, {
        settings_get_global: () => ({}),
        vcs_roots: () => [{ root: `/dev/${repo}`, name: repo, branch: "main" }],
        vcs_remotes: () => [{ name: "origin", url: `${url}.git`, resolvedUrl: null }],
        gh_project_account_status: () => status,
        gh_availability: () => ({ kind: "ready", login, repo: { nameWithOwner, url } }),
        gh_api: ({ request }: { request: { endpoint: string; body?: string | null } }) => {
          if (request.endpoint === "user") return JSON.stringify({ login, id: 1 });
          const parsed = request.body ? (JSON.parse(request.body) as { variables?: { query?: string } }) : {};
          if (parsed.variables?.query?.startsWith("type:"))
            return JSON.stringify({
              data: {
                search: {
                  pageInfo: { startCursor: null, endCursor: null, hasNextPage: false, hasPreviousPage: false },
                  nodes: [],
                },
              },
            });
          return JSON.stringify({
            data: {
              repository: {
                id: "R1",
                owner: { __typename: "User", id: "O1", login: "acme" },
                nameWithOwner,
                viewerPermission: "WRITE",
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                defaultBranchRef: { name: "main" },
                isFork: false,
                url,
                sshUrl: `git@github.com:${nameWithOwner}.git`,
              },
              viewer: {
                __typename: "User",
                id: "U1",
                login,
                url: `https://github.com/${login}`,
                avatarUrl: "",
                name: null,
              },
            },
          });
        },
      });
    },
    { login: LOGIN, repo: REPO },
  );
}

const resize = (page: Page, width: number) =>
  page.evaluate(async (width) => {
    const path = "/src/workbench/toolwindows/store.ts";
    (await import(/* @vite-ignore */ path)).setToolWindowSize("left", width);
  }, width);

for (const { id, title, search } of [
  { id: "pullRequests", title: "Pull Requests", search: "Search pull requests" },
  { id: "githubIssues", title: "GitHub Issues", search: "Search issues" },
]) {
  test(`${title} header shows the repository tab and the account without clipping`, async ({ workbench: page }) => {
    await stubGithub(page);
    await page.evaluate(async (id) => {
      const contributions = "/src/workbench/contributions.ts";
      (await import(/* @vite-ignore */ contributions)).toolWindowService().show(id, true);
    }, id);
    await expect(page.getByRole("textbox", { name: search })).toBeVisible();

    const header = page.locator(`[data-toolwindow="${id}"] header`);
    const tab = header.getByRole("tab");
    const label = tab.getByText(REPO, { exact: true });
    const badge = header.getByRole("button", { name: `@${LOGIN}`, exact: true });
    const truncated = (el: Element) => el.scrollWidth > el.clientWidth;
    const fits = () =>
      header.evaluate((element) => {
        const inside = (item: Element, container: Element) => {
          const box = item.getBoundingClientRect();
          const bounds = container.getBoundingClientRect();
          return box.width > 0 && box.left >= bounds.left && box.right <= bounds.right;
        };
        // A tab is clipped by its strip, not by the header.
        return (
          [...element.querySelectorAll("button")].every((button) => inside(button, element)) &&
          [...element.querySelectorAll('[role="tab"]')].every((tab) => inside(tab, tab.closest('[role="tablist"]')!))
        );
      });

    await resize(page, 368);
    await expect(tab).toHaveCount(1);
    await expect.poll(fits, { message: "tab and buttons stay inside the 368px header" }).toBe(true);
    await expect(header.getByText(title, { exact: true })).toHaveCount(0);
    await expect(header.getByRole("button", { name: "Show Hidden Tabs" })).toHaveCount(0);
    expect(await label.evaluate(truncated), "repository name is shown in full").toBe(false);
    expect(await badge.evaluate(truncated), "account is shown in full").toBe(false);

    await resize(page, 260);
    await expect.poll(() => label.evaluate(truncated), { message: "repository name is ellipsized" }).toBe(true);
    await expect(label).toHaveCSS("text-overflow", "ellipsis");
    await expect(badge).toHaveCSS("text-overflow", "ellipsis");
    await expect.poll(fits, { message: "tab and buttons stay inside the narrow header" }).toBe(true);
    // A lone tab shortens its label: there is no hidden tab to list.
    await expect(header.getByRole("button", { name: "Show Hidden Tabs" })).toHaveCount(0);
  });
}
