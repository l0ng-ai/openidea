import { executeAction, type Action } from "@/platform/actions";

const titles = {
  togglePreview: "Preview Diff",
  locate: "Select Opened File",
  groupByDirectory: "Group by Directory",
  expandAll: "Expand All",
  collapseAll: "Collapse All",
};

type Control = keyof typeof titles;
type Controls = Record<Control, () => void> & { preview: boolean; directory: boolean };
const panes = new Map<string, Controls>();

export function bindReviewControls(mount: string, controls: Controls) {
  panes.set(mount, controls);
  return () => void panes.delete(mount);
}

// Find Action takes DOM focus but preserves the workbench's active focus scope.
// A toolbar or popup explicitly targets the pane it was opened from.
function controls(arg?: unknown) {
  if (typeof arg === "string") return panes.get(arg);
  const root = document.querySelector<HTMLElement>("[data-readonly-review][data-focus-active]");
  if (!root || root.closest("[hidden], [inert]")) return;
  return panes.get(root.dataset.readonlyReview!);
}

const actionId = (control: Control) => `plugins.review.${control}`;

export function runReviewAction(control: Control, mount: string) {
  void executeAction(actionId(control), mount);
}

function action(control: Control, toggle?: "preview" | "directory"): Action {
  return {
    id: actionId(control),
    category: "Plugins",
    title: titles[control],
    enabled: ({ arg }) => !!controls(arg),
    toggled: toggle && (() => controls()?.[toggle] ?? false),
    run: ({ arg }) => controls(arg)?.[control](),
  };
}

export const reviewActions = [
  action("togglePreview", "preview"),
  action("locate"),
  action("groupByDirectory", "directory"),
  action("expandAll"),
  action("collapseAll"),
];
