/**
 * Which files a task's Changes tabs show as kept: one state for all of them, from the first
 * shown to the last closed. An answer of the review queue counts for every task. The others are
 * this task's alone, and an agent's next edit of the file ends them.
 */
import { createStore } from "zustand";
import { call, commands } from "@/platform/ipc";
import { useAgents } from "../storeState";
import { queuePath, useReview } from "./store";
import { agentWorking } from "./working";

export interface Mark {
  /** An answer of the queue can't be taken back. */
  by: "queue" | "tab";
  /** What was kept, to tell when an agent edits the file again; none for what has no text to show. */
  text?: string;
  /** Of the file as it was kept; `null`: there is no file. Neither known, the file is still to be read. */
  stamp?: string | null;
  /** An agent worked while the file couldn't be compared. */
  agent?: boolean;
}

function createAnswers(task: string) {
  const store = createStore<{ marks: ReadonlyMap<string, Mark> }>(() => ({
    marks: new Map([...useReview.getState().answered].map((path) => [path, { by: "queue" }])),
  }));
  /** Whether an agent worked since the files were last compared: only it brings one back. */
  let worked = agentWorking();

  const update = (changed: readonly (readonly [string, Mark | null])[]) => {
    if (!changed.length) return;
    const marks = new Map(store.getState().marks);
    for (const [path, mark] of changed) {
      if (mark) marks.set(path, mark);
      else marks.delete(path);
    }
    store.setState({ marks });
  };

  /** Texts are compared, not times: a file only touched stays kept. */
  const compare = async (byAgent: boolean) => {
    const { changes, turnChanges } = useAgents.getState();
    const listed = [...(turnChanges.get(task) ?? []), ...(changes.get(task) ?? [])];
    const files = new Map(listed.map((f) => [queuePath(f.path), f]));
    const marked = [...store.getState().marks];
    const kept = marked.filter(([path]) => files.has(path));
    // Out of the list, or missing, for a moment only, as while Git rewrites it.
    const later = marked.filter(([path]) => !files.has(path));
    // Read before the texts: an edit in between shows next time.
    const stamps = kept.length ? await call(commands.fsStamps(kept.map(([path]) => path))).catch(() => null) : null;
    const due = kept.flatMap(([path, mark], i) => {
      const stamp = stamps ? (stamps[i] ?? null) : undefined;
      if (stamp === null && files.get(path)!.kind !== "deleted") {
        later.push([path, mark]);
        return [];
      }
      return stamp !== undefined && mark.stamp === stamp && !mark.agent ? [] : [{ path, mark, stamp }];
    });
    // From disk: an open document may not have followed the agent yet.
    const found = due.length
      ? await call(commands.fsDiffTexts(due.map(({ path, mark }) => ({ path, text: mark.text ?? "" }))))
      : [];
    const next = due.map(({ path, mark, stamp }, i) => {
      const diff = found[i]!;
      const by = byAgent || mark.agent;
      if (diff.kind === "unread" && stamp !== null) return { path, mark, now: { ...mark, agent: by } };
      const same =
        stamp === null || mark.stamp === null
          ? stamp === mark.stamp
          : diff.kind === "changes" && mark.text !== undefined
            ? !diff.changes.length
            : mark.stamp === stamp;
      if (same) return { path, mark, now: { by: mark.by, text: mark.text, stamp } };
      const known = mark.text !== undefined || mark.stamp !== undefined;
      // A binary file has only its stamp to go by.
      const now = by && known ? null : diff.kind === "noText" ? { by: mark.by, stamp } : undefined;
      return { path, mark, now, stamp };
    });
    // The user's own edits, and answers given in the editor: from here on the file as it is now.
    const read = next.filter((n) => n.now === undefined);
    const texts = read.length ? await call(commands.fsReadTexts(read.map((n) => n.path))) : [];
    read.forEach(
      (n, i) => (n.now = { by: n.mark.by, text: texts[i] ?? "", stamp: n.stamp === null ? null : undefined }),
    );
    const { marks } = store.getState();
    update(
      [
        ...next.map(({ path, mark, now }) => [path, mark, now ?? null] as const),
        ...(byAgent ? later : []).flatMap(([path, mark]) =>
          mark.agent ? [] : [[path, mark, { ...mark, agent: true }] as const],
        ),
        // An answer changed meanwhile stands.
      ].flatMap(([path, mark, now]) => (marks.get(path) === mark ? [[path, now] as const] : [])),
    );
  };

  let comparing = false;
  let again = false;
  /** One at a time, so that no comparison takes an agent's edit for the user's. */
  const check = () => {
    if (comparing) {
      again = true;
      return;
    }
    comparing = true;
    const byAgent = worked;
    worked = agentWorking();
    void compare(byAgent)
      .catch(() => (worked ||= byAgent))
      .finally(() => {
        comparing = false;
        if (!again) return;
        again = false;
        check();
      });
  };

  const stops = [
    useReview.subscribe((s, prev) => {
      const { marks } = store.getState();
      const back = [...s.files.keys()].filter((path) => marks.has(path));
      const kept = [...s.answered].filter((path) => !prev.answered.has(path) && !marks.has(path));
      if (!back.length && !kept.length) return;
      update([...back.map((path) => [path, null] as const), ...kept.map((path) => [path, { by: "queue" }] as const)]);
      if (kept.length) check();
    }),
    useAgents.subscribe((s, prev) => {
      if (s.tasks !== prev.tasks) {
        if (!s.tasks.has(task)) return closeAnswers(task);
        worked ||= agentWorking(s.tasks);
      }
      if (s.changes.get(task) !== prev.changes.get(task) || s.turnChanges.get(task) !== prev.turnChanges.get(task))
        check();
    }),
  ];
  check();
  return {
    store,
    mark: (path: string, mark: Mark | null) => update([[queuePath(path), mark]]),
    stop: () => stops.forEach((stop) => stop()),
  };
}

const open = new Map<string, ReturnType<typeof createAnswers>>();

export function answersFor(task: string) {
  let answers = open.get(task);
  if (!answers) open.set(task, (answers = createAnswers(task)));
  return answers;
}

export function closeAnswers(task: string) {
  open.get(task)?.stop();
  open.delete(task);
}
