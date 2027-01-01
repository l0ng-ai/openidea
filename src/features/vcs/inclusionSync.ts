/**
 * Commit inclusion shared between a project window and its diff windows (a separate webview
 * each, with its own commit store): a diff window starts from its project window's inclusion,
 * and a checkbox ticked on either side reaches the other (#9046).
 */
import { emitTo } from "@tauri-apps/api/event";
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import { auxiliaryWindow, windowLabel } from "@/platform/auxWindow";
import { isTauri } from "@/platform/ipc";
import { workflowSettings } from "@/platform/workflowSettings";
import { checkOf, type CheckState } from "./changes";
import { effectiveListChecks, useChangelists } from "./changelists";
import { useCommit, type CommitState, type ExcludedHunkLines } from "./commitStore";
import { useVcs } from "./store";

export const INCLUSION_EVENT = "openidea://vcs/inclusion";
export const INCLUSION_REQUEST = "openidea://vcs/inclusion-request";

/** One file's inclusion; `null` fields are cleared (the default applies). */
export interface InclusionEntry {
  path: string;
  check: CheckState | null;
  excluded: string[] | null;
  lines: [key: string, old: number[], current: number[]][] | null;
}

export interface InclusionMessage {
  from: string;
  entries: InclusionEntry[];
}

type Inclusion = Pick<CommitState, "checks" | "excludedHunks" | "excludedHunkLines">;

function entryOf(s: Inclusion, path: string, check = s.checks.get(path) ?? null): InclusionEntry {
  const lines = s.excludedHunkLines.get(path);
  return {
    path,
    check,
    excluded: s.excludedHunks.has(path) ? [...s.excludedHunks.get(path)!] : null,
    lines: lines ? [...lines].map(([key, l]) => [key, [...l.old], [...l.current]]) : null,
  };
}

/** The files whose inclusion differs between `prev` and `next`. */
export function changedEntries(prev: Inclusion, next: Inclusion): InclusionEntry[] {
  if (
    prev.checks === next.checks &&
    prev.excludedHunks === next.excludedHunks &&
    prev.excludedHunkLines === next.excludedHunkLines
  )
    return [];
  const paths = new Set<string>();
  for (const [a, b] of [
    [prev.checks, next.checks],
    [prev.excludedHunks, next.excludedHunks],
    [prev.excludedHunkLines, next.excludedHunkLines],
  ] as const) {
    if (a === b) continue;
    for (const key of new Set([...a.keys(), ...b.keys()])) if (a.get(key) !== b.get(key)) paths.add(key);
  }
  return [...paths].map((path) => entryOf(next, path));
}

/**
 * Every changed file's effective inclusion in this window (change list defaults applied, or the
 * list chosen in the Commit dialog), for a diff window that starts without them.
 */
export function effectiveEntries(): InclusionEntry[] {
  const { status, root } = useVcs.getState();
  const s = useCommit.getState();
  const lists = useChangelists.getState().state;
  const effective = effectiveListChecks(status, root ?? "", lists, s.checks, s.dialogList);
  const byDefault = workflowSettings().vcs.commit.includeChangesByDefault;
  // As stored: the diff window resolves it against the file's sides, which may change later.
  return status.map((fs) => entryOf(s, fs.path, effective.get(fs.path) ?? checkOf(fs, effective, byDefault)));
}

let applying = false;

/** Applies `entries` from the other window without sending them back. */
export function applyEntries(entries: readonly InclusionEntry[]) {
  if (!entries.length) return;
  const s = useCommit.getState();
  const checks = new Map(s.checks);
  const excludedHunks = new Map(s.excludedHunks);
  const excludedHunkLines = new Map(s.excludedHunkLines);
  for (const e of entries) {
    if (e.check) checks.set(e.path, e.check);
    else checks.delete(e.path);
    if (e.excluded) excludedHunks.set(e.path, new Set(e.excluded));
    else excludedHunks.delete(e.path);
    if (e.lines)
      excludedHunkLines.set(
        e.path,
        new Map(
          e.lines.map(([key, old, current]): [string, ExcludedHunkLines] => [
            key,
            { old: new Set(old), current: new Set(current) },
          ]),
        ),
      );
    else excludedHunkLines.delete(e.path);
  }
  applying = true;
  try {
    useCommit.setState({ checks, excludedHunks, excludedHunkLines });
  } finally {
    applying = false;
  }
}

/** The diff windows of project window `label`. */
async function diffWindowsOf(label: string): Promise<string[]> {
  return (await getAllWindows())
    .map((w) => w.label)
    .filter((l) => {
      const aux = auxiliaryWindow(l);
      return aux?.kind === "diff" && aux.parent === label;
    });
}

/**
 * Keeps this window's inclusion in step with the other side: `parent` is the project window of
 * a diff window, `null` in a project window (which answers its diff windows' requests).
 */
export function installInclusionSync(parent: string | null): () => void {
  if (!isTauri()) return () => {};
  const label = windowLabel();
  const send = (entries: InclusionEntry[]) => {
    const message: InclusionMessage = { from: label, entries };
    const targets = parent ? Promise.resolve([parent]) : diffWindowsOf(label);
    void targets
      .then((labels) => Promise.all(labels.map((to) => emitTo(to, INCLUSION_EVENT, message))))
      .catch((e) => console.warn("cannot share commit inclusion", e));
  };
  const offStore = useCommit.subscribe((s, p) => {
    if (applying) return;
    // Another list in the Commit dialog changes what is included without changing a checkbox.
    const entries = !parent && s.dialogList !== p.dialogList ? effectiveEntries() : changedEntries(p, s);
    if (entries.length) send(entries);
  });
  const native = getCurrentWindow();
  const offs: Promise<() => void>[] = [
    native.listen<InclusionMessage>(INCLUSION_EVENT, ({ payload }) => {
      if (payload.from !== label) applyEntries(payload.entries);
    }),
  ];
  if (parent) {
    void emitTo(parent, INCLUSION_REQUEST, { from: label }).catch(() => {});
  } else {
    offs.push(
      native.listen<{ from: string }>(INCLUSION_REQUEST, ({ payload }) => {
        const message: InclusionMessage = { from: label, entries: effectiveEntries() };
        void emitTo(payload.from, INCLUSION_EVENT, message).catch(() => {});
      }),
    );
  }
  return () => {
    offStore();
    for (const off of offs) void off.then((f) => f()).catch(() => {});
  };
}
