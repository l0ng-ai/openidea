import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAction } from "@/platform/actions";
import type { MenuItem } from "@/ui";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn() };
});

import { CommitToolWindow, moreActionsMenu } from "../CommitView";
import { registerVcsActions } from "../actions";
import { useVcs } from "../store";

/** The action of each row, "-" for a separator. */
const rows = (items: MenuItem[]) =>
  items.map((item) => (item.kind === "action" ? item.action : item.kind === "separator" ? "-" : item.kind));

const labels = (items: MenuItem[]) =>
  items.map((item) =>
    item.kind === "action" ? getAction(item.action)?.title : item.kind === "separator" ? "-" : item.kind,
  );

const MORE_ACTIONS_LABELS = [
  "Update Project…",
  "Push…",
  "New Branch…",
  "Branches…",
  "Checkout Tag or Revision…",
  "Fetch",
  "Merge…",
  "Rebase…",
];

let unregister: () => void = () => {};

beforeEach(() => {
  useVcs.setState({ available: true, root: "/p", repo: "/p", roots: ["/p"], status: [] });
  unregister = registerVcsActions();
});

afterEach(() => unregister());

it("puts the Git operations the commit toolbar has no button for behind More Actions", () => {
  expect(rows(moreActionsMenu())).toEqual([
    "vcs.update",
    "vcs.push",
    "-",
    "vcs.newBranch",
    "vcs.branches",
    "vcs.checkoutRevision",
    "-",
    "vcs.fetch",
    "vcs.merge",
    "vcs.rebase",
  ]);
});

it("names every row from its action, so labels, shortcuts and enablement stay in one place", () => {
  for (const item of moreActionsMenu()) {
    if (item.kind !== "action") continue;
    expect(getAction(item.action), item.action).toBeDefined();
  }
  expect(labels(moreActionsMenu()).filter((label) => label !== "-")).toEqual(MORE_ACTIONS_LABELS);
});

it("ends the toolbar with More Actions, after the tree actions", () => {
  render(<CommitToolWindow />);
  const toolbar = screen.getByRole("toolbar", { name: "Changes" });
  const names = within(toolbar)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label"));
  // Refresh and Rollback come first; More Actions closes the toolbar, as in IDEA.
  expect(names).toEqual(expect.arrayContaining(["Refresh", "Rollback…", "More Actions"]));
  expect(names.indexOf("Refresh")).toBe(0);
  expect(names[names.length - 1]).toBe("More Actions");
  expect(names.indexOf("More Actions")).toBeGreaterThan(names.indexOf("Collapse All"));
});

it("drops the Git operations into a dropdown", () => {
  render(<CommitToolWindow />);
  const trigger = screen.getByRole("button", { name: "More Actions" });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
  expect(items).toHaveLength(MORE_ACTIONS_LABELS.length);
  // Separators group sync, branches and the rest; the rows keep that order.
  const order = items.map((item) => MORE_ACTIONS_LABELS.findIndex((name) => item.textContent?.startsWith(name)));
  expect(order).toEqual(MORE_ACTIONS_LABELS.map((_, index) => index));
});
