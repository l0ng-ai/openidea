import type { EditorView } from "@codemirror/view";
import { executeActionFrom, getAction, isActionEnabled, isActionVisible } from "@/platform/actions";
import type { MenuItem } from "@/ui";
import { diffSideSource, type DiffData, type DiffSide } from "./diffInput";
import { repoOf, vcsKindOf } from "./store";

const panes = ["left", "middle", "right"] as const;
type Pane = (typeof panes)[number];
type LineRange = { first: number; last: number };
type Location = Partial<Record<Pane, readonly LineRange[]>>;

function source(side: DiffSide, path: string, repo: string | null) {
  const origin = diffSideSource(side);
  switch (origin.type) {
    case "rev":
      if (!repo || origin.svn || vcsKindOf(repo) !== "git") return null;
      return {
        source: origin.rev === ":0" || origin.rev === ":" ? "git-index" : "git-revision",
        path: origin.path ?? path,
        ...(origin.rev === ":0" || origin.rev === ":" ? {} : { revision: origin.rev }),
      };
    case "worktree":
    case "file":
      return { source: "disk", path: origin.type === "file" ? origin.path : path };
    case "text":
      return origin.absent ? { source: "absent" } : null;
    default:
      return null;
  }
}

function comparison(data: DiffData) {
  const repo = repoOf(data.path);
  const left = source(data.left, data.path, repo);
  const right = source(data.right, data.path, repo);
  const middle = data.middle && source(data.middle, data.path, repo);
  if (!left || !right || (data.middle && !middle)) return null;
  return { repository: repo, path: data.path, left, ...(middle ? { middle } : {}), right };
}

export function diffSelection(view: EditorView, line: number): LineRange[] | undefined {
  const { doc, selection } = view.state;
  const ranges = selection.ranges
    .filter(({ empty }) => !empty)
    .map(({ from, to }) => ({ first: doc.lineAt(from).number - 1, last: doc.lineAt(to - 1).number - 1 }));
  return ranges.some(({ first, last }) => first <= line && line <= last) ? ranges : undefined;
}

/** The version a side shows, named the way the diff labels it. */
function version(side: DiffSide): string {
  const origin = diffSideSource(side);
  switch (origin.type) {
    case "rev":
      return origin.label ?? (origin.rev === ":0" || origin.rev === ":" ? "Index" : origin.rev);
    case "worktree":
      return origin.label ?? "Local Version";
    case "file":
      return origin.label ?? origin.path;
    default:
      return origin.label;
  }
}

function nonEmpty(ranges: Location): Location | null {
  return Object.keys(ranges).length ? ranges : null;
}

/** `ranges` as plain text, 1-based with both ends included: `left 12-18, right 14-20`. */
function describe(ranges: Location): string {
  return panes
    .flatMap((pane) => {
      const values = ranges[pane];
      return values?.length
        ? [
            `${pane} ${values
              .map(({ first, last }) => (first === last ? `${first + 1}` : `${first + 1}-${last + 1}`))
              .join(", ")}`,
          ]
        : [];
    })
    .join(", ");
}

/**
 * One **Explain Changes** row for the diff's context menu. It sends the narrowest scope the click
 * offers: the selected lines, else the hunk under the cursor, else the whole file.
 */
export function analyzeDiffItems(data: DiffData, selection: Location = {}, hunk: Location = {}): MenuItem[] {
  const action = getAction("agents.newTask");
  const file = comparison(data);
  if (!file || !action || !isActionVisible(action)) return [];
  const selected = nonEmpty(selection);
  const current = selected ?? nonEmpty(hunk);
  const arg = [
    "In one or two sentences, explain the likely reason for this change.",
    `File: ${file.path}`,
    `Versions: ${[version(data.left), ...(data.middle ? [version(data.middle)] : []), version(data.right)].join(" -> ")}`,
    `Lines: ${
      selected
        ? `the selected lines, ${describe(selected)}`
        : current
          ? `the current hunk, ${describe(current)}`
          : "the whole file"
    }`,
  ].join("\n");
  const disabled = !isActionEnabled(action, undefined, arg);
  return [
    {
      id: "diff.analyzeChanges",
      kind: "item",
      label: "Explain Changes",
      icon: "toolwindow-agents",
      disabled,
      run: disabled ? undefined : () => void executeActionFrom("menu", action.id, arg),
    },
  ];
}
