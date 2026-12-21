import type { BranchReviewTarget, ReviewCommit, ReviewRange } from "@/bindings";

export interface ReviewStep {
  repo: string;
  key: string;
  /** The merge rows containing this commit, outermost first. */
  parents: string[];
  walk?: string;
  head?: string | null;
  mergeBase?: string | null;
  index: number;
  commit: ReviewCommit | null;
}

export interface ReviewSelection {
  anchor: ReviewStep;
  lead: ReviewStep;
}

export function childRanges(range: ReviewRange, parents: string[]): ReviewRange[] {
  return parents.slice(1).map((tip, i) => ({ tip, exclude: [...range.exclude, ...parents.slice(0, i + 1)] }));
}

function sameWalk(a: ReviewStep, b: ReviewStep) {
  return a.repo === b.repo && a.walk === b.walk && a.parents.at(-1) === b.parents.at(-1);
}

export function includesStep({ anchor, lead }: ReviewSelection, step: ReviewStep) {
  return (
    sameWalk(anchor, step) &&
    step.index >= Math.min(anchor.index, lead.index) &&
    step.index <= Math.max(anchor.index, lead.index)
  );
}

export function selectReview(
  selection: ReviewSelection[],
  step: ReviewStep,
  modifiers: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean },
): ReviewSelection[] {
  const single = { anchor: step, lead: step };
  const previous = selection.find((s) => s.anchor.repo === step.repo);
  if (modifiers.shiftKey && selection.length) {
    if (!previous || !sameWalk(previous.anchor, step)) return selection;
    return selection.map((s) => (s === previous ? { anchor: s.anchor, lead: step } : s));
  }
  if (modifiers.metaKey || modifiers.ctrlKey) {
    if (!previous) return [...selection, single];
    if (previous.anchor.key === step.key && previous.lead.key === step.key)
      return selection.filter((s) => s !== previous);
    return selection;
  }
  return [single];
}

export function reviewTarget({ anchor, lead }: ReviewSelection): BranchReviewTarget {
  const [first, last] = anchor.index <= lead.index ? [anchor, lead] : [lead, anchor];
  return first.commit
    ? { kind: "range", oldest: first.commit.id, newest: last.commit?.id ?? null }
    : { kind: "uncommitted" };
}

export function visibleStepIndex(steps: { key: string }[], key: string, parents?: string[]) {
  let index = steps.findIndex((step) => step.key === key);
  if (parents)
    for (let i = parents.length - 1; index < 0 && i >= 0; i--)
      index = steps.findIndex((step) => step.key === parents[i]);
  return index;
}

/** Expanded children form a detour only after explicit selection. Leaving a detour skips its merge. */
export function adjacentStep<T extends Pick<ReviewStep, "key" | "parents">>(
  steps: T[],
  current: ReviewStep | undefined,
  dir: 1 | -1,
): T | undefined {
  if (!current) return dir === 1 ? steps[0] : undefined;
  const start = visibleStepIndex(steps, current.key, current.parents);
  if (start < 0) return;
  let depth = steps[start]!.parents.length;
  for (let i = start + dir; i >= 0 && i < steps.length; i += dir) {
    const step = steps[i]!;
    if (step.parents.length > depth) continue;
    if (current.parents.includes(step.key)) {
      depth = step.parents.length;
      continue;
    }
    return step;
  }
}
