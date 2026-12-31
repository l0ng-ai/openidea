/**
 * Rollback… and Keep in the header of each file a local task changed. Keep is the editor's
 * Keep File: for a file in the review queue it asks the queue, and an answer given in the
 * editor counts here.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import type { AgentChange } from "@/bindings";
import { whenAllSynced } from "@/editor/api";
import type { CombinedDiffHandle, CombinedDiffItem } from "@/features/vcs/CombinedDiff";
import { useProject } from "@/platform/project";
import { Button, T } from "@/ui";
import { keepShown } from "../review/keep";
import { answersFor } from "../review/answers";
import { queuePath, useReview } from "../review/store";
import styles from "../Session.module.css";

export function useFileAnswers({
  task,
  on,
  changes,
  items,
  diff,
  scroll,
  rollback,
  rollbackDisabled,
}: {
  task: string;
  /** Whether the task's files can be answered here. */
  on: boolean;
  /** The files that can be, by the key of their diff, in the order shown. */
  changes: ReadonlyMap<string, AgentChange>;
  /** The diffs shown: the keys change with the groups of the list, the paths don't. */
  items: readonly CombinedDiffItem[] | null;
  diff: React.RefObject<CombinedDiffHandle | null>;
  /** Focus goes to the scrolling diff when nothing is left to answer. */
  scroll: () => HTMLElement | null | undefined;
  rollback: (change: AgentChange) => Promise<void>;
  rollbackDisabled: boolean;
}) {
  const { store, mark } = answersFor(task);
  const marks = useStore(store, (s) => s.marks);
  const queue = useReview((s) => s.files);
  /** The kept ones among `changes`, by path: answered, and not waiting in the review queue again. */
  const kept = useMemo(
    () =>
      new Map(
        [...(on ? changes.values() : [])].flatMap(({ path }) => {
          const by = marks.get(queuePath(path))?.by;
          return by && !queue.has(queuePath(path)) ? [[path, by] as const] : [];
        }),
      ),
    [on, changes, marks, queue],
  );
  const reviewOn = useProject((s) => !!s.settings?.agents?.reviewEdits);
  const folded = useMemo(
    () => new Set([...changes].flatMap(([key, change]) => (kept.has(change.path) ? [key] : []))),
    [changes, kept],
  );
  /** The file (by path) whose Keep takes the focus, and whether the view goes there. */
  const [focus, setFocus] = useState<{ path: string; reveal: boolean } | null>(null);
  /** The file being answered and the unanswered one after it, by path. */
  const answering = useRef<{ path: string; next?: string } | null>(null);
  const running = useRef(false);
  const live = useRef({ changes, kept, rollback });
  useLayoutEffect(() => {
    live.current = { changes, kept, rollback };
  });
  useLayoutEffect(() => {
    const at = answering.current;
    const listed = (path?: string) => [...changes.values()].some((change) => change.path === path);
    if (!at || (listed(at.path) && !kept.has(at.path))) return;
    answering.current = null;
    // The button went with the answer. Focus anywhere else is where the user went meanwhile.
    const view = scroll();
    if (!view || (document.activeElement && !document.activeElement.contains(view))) return;
    if (at.next && listed(at.next)) setFocus({ path: at.next, reveal: true });
    else view.focus({ preventScroll: true });
  }, [changes, kept, scroll]);
  const next = focus?.reveal ? items?.find(({ key }) => changes.get(key)?.path === focus.path)?.key : undefined;
  useLayoutEffect(() => {
    if (next) diff.current?.reveal(next);
  }, [next, diff]);

  const answer = useCallback(async (key: string, run: (change: AgentChange) => Promise<unknown>) => {
    const { changes, kept } = live.current;
    const change = changes.get(key);
    if (!change || running.current) return;
    const paths = [...changes.values()].map((c) => c.path);
    const at = paths.indexOf(change.path);
    const next = [...paths.slice(at + 1), ...paths.slice(0, at)].find((path) => !kept.has(path));
    const mine = { path: change.path, next };
    answering.current = mine;
    // Refused or cancelled, the file stays; an answer is moved on from once the list shows it.
    running.current = true;
    const answered = await run(change).finally(() => (running.current = false));
    if (!answered && answering.current === mine) answering.current = null;
  }, []);

  const keep = useCallback(
    (key: string) =>
      answer(key, async ({ path, kind }) => {
        // Only what is on screen at the click can be kept: a folded file is shown first.
        const shown = diff.current?.shownText(key);
        if (shown === undefined) return void diff.current?.reveal(key);
        await whenAllSynced().catch(() => {});
        const kept = await keepShown(path, shown, kind === "deleted");
        if (kept) mark(path, kept);
        return kept;
      }),
    [answer, diff, mark],
  );
  const rollBack = useCallback(
    (key: string) =>
      answer(key, async (change) => {
        await live.current.rollback(change);
        return false;
      }),
    [answer],
  );

  const fileActions = useCallback(
    (key: string) => {
      const change = on && changes.get(key);
      if (!change) return null;
      const focused = focus?.path === change.path ? { focus: true, onFocused: () => setFocus(null) } : {};
      const by = kept.get(change.path);
      if (!by)
        return (
          <>
            <Button size="small" variant="ghost" disabled={rollbackDisabled} onClick={() => void rollBack(key)}>
              Rollback…
            </Button>
            <AnswerButton {...focused} label="Keep" onClick={() => void keep(key)} />
          </>
        );
      // Keep of the review queue cannot be taken back, and undoing it here only would leave two answers.
      if (reviewOn || by === "queue")
        return (
          <span className={styles.muted}>
            <T>Kept</T>
          </span>
        );
      return (
        <AnswerButton
          ghost
          label="Undo Keep"
          onClick={() => {
            mark(change.path, null);
            setFocus({ path: change.path, reveal: false });
          }}
        />
      );
    },
    [on, changes, kept, focus, reviewOn, rollbackDisabled, keep, rollBack, mark],
  );
  return { kept, folded, fileActions: on ? fileActions : undefined, mark };
}

/** Focus follows the answers, so a held Enter would give one after another: repeats are ignored. */
function AnswerButton({
  label,
  ghost,
  focus,
  onFocused,
  onClick,
}: {
  label: string;
  ghost?: boolean;
  focus?: boolean;
  onFocused?: () => void;
  onClick: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focus) return;
    button.current?.focus({ preventScroll: true });
    onFocused?.();
  });
  return (
    <Button
      ref={button}
      size="small"
      variant={ghost ? "ghost" : undefined}
      onKeyDown={(e) => {
        if (e.repeat && e.key === "Enter") e.preventDefault();
      }}
      onClick={(e) => {
        // The next file's button comes under the pointer: a double click answers one file.
        if (e.detail !== 2) onClick();
      }}
    >
      {label}
    </Button>
  );
}
