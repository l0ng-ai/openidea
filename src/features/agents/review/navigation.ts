/**
 * Moving between the pending hunks: by line within a file, then by path across the queue. The
 * caret lands on the first changed word, as a paragraph can be many screens tall.
 */
import { foldedRanges, unfoldEffect } from "@codemirror/language";
import { EditorSelection, type EditorState, type StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { activeEditor } from "@/editor/api";
import { NAVIGATE_EVENT } from "@/editor/core/model/navHistory";
import { editorService, notifications } from "@/workbench/contributions";
import { hunkAtCaret, reviewField, reviewHunks, type ReviewHunk } from "./hunks";
import { queuePath, useReview } from "./store";
import { watchUser, type Watch } from "./userActed";
import { hunkWords } from "./words";

/** An editor showing a file of the queue. */
interface Reviewing {
  view: EditorView;
  ctx: { path: string };
}

interface Target {
  /** Where the caret goes, within the hunk's `from`–`to`. */
  pos: number;
  from: number;
  to: number;
}

function targetOf(state: EditorState, hunk: ReviewHunk): Target {
  const words = hunk.oldText ? hunkWords(hunk.oldText, hunk.newText) : null;
  const span = words?.new[0];
  // A marked span can begin with the space before its word.
  const word = span ? span.from + Math.max(0, hunk.newText.slice(span.from, span.to).search(/\S/)) : words?.gaps[0];
  const since = state.field(reviewField).since;
  const pos = word === undefined ? hunk.from : (since?.mapPos(hunk.at + word, 1) ?? hunk.at + word);
  return { pos, from: hunk.from, to: hunk.to };
}

function jump(view: EditorView, target: Target) {
  const { length } = view.state.doc;
  const pos = Math.min(target.pos, length);
  const effects: StateEffect<unknown>[] = [];
  foldedRanges(view.state).between(Math.min(target.from, length), Math.min(target.to, length), (from, to) => {
    effects.push(unfoldEffect.of({ from, to }));
  });
  // Sideways too, without soft wrap; the margin keeps the whole word clear of the overview lane.
  effects.push(EditorView.scrollIntoView(pos, { y: "center", x: "nearest", xMargin: 120 }));
  view.dispatch({ selection: EditorSelection.cursor(pos), effects, userEvent: NAVIGATE_EVENT });
  view.focus();
}

type End = "first" | "last";

/** A file being opened for one of its hunks, which are not known until its review answer. */
let arriving: { path: string; end: End; watch: Watch; expiry: ReturnType<typeof setTimeout> } | null = null;

function forget() {
  if (!arriving) return;
  clearTimeout(arriving.expiry);
  arriving.watch.stop();
  arriving = null;
}

/** Whether an editor of `path` is about to be moved: its place on screen is not to be held. */
export function isArriving(path: string) {
  if (arriving && !arriving.watch.untouched()) forget();
  return arriving?.path === queuePath(path);
}

export function arrive(view: EditorView, path: string) {
  const hunks = reviewHunks(view.state);
  if (!isArriving(path) || !hunks.length) return;
  const hunk = hunks[arriving!.end === "first" ? 0 : hunks.length - 1]!;
  forget();
  jump(view, targetOf(view.state, hunk));
}

/** For an editor kept from before, which has its answer already and will not ask again. */
export function arriveKept(view: EditorView, path: string) {
  const file = useReview.getState().files.get(queuePath(path));
  if (view.state.field(reviewField, false)?.revision === file?.revision) arrive(view, path);
}

async function openAt(path: string, end: End) {
  forget();
  const request = { path, end, watch: watchUser(path), expiry: setTimeout(forget, 5000) };
  arriving = request;
  try {
    await editorService().openFile(path, { focus: true });
  } catch (e) {
    if (arriving === request) forget();
    throw e;
  }
  // Shown already; one that is mounted later moves when it takes the focus.
  const editor = activeEditor();
  if (editor && queuePath(editor.ctx.path) === path) arriveKept(editor.view, editor.ctx.path);
}

/** The files of the queue that have something to show, in the order they are walked. */
export const queueFiles = (files = useReview.getState().files) =>
  [...files.values()]
    .filter((f) => f.hunks > 0)
    .map((f) => f.path)
    .sort();

/** The file after or before `path` in the queue, going round; `path` need not be in it. */
function adjacent(path: string | undefined, direction: 1 | -1): string | undefined {
  const files = queueFiles().filter((f) => f !== path);
  const after = files.findIndex((f) => !path || f > path);
  const at = after < 0 ? files.length : after;
  return files.at((direction > 0 ? at : at - 1) % (files.length || 1));
}

/** The next or previous pending hunk, from the caret of `editor`. */
export async function goToChange(direction: 1 | -1, editor: Reviewing | null = activeEditor()) {
  const hunks = editor ? reviewHunks(editor.view.state) : [];
  const path = editor ? queuePath(editor.ctx.path) : undefined;
  if (editor && hunks.length) {
    const { state } = editor.view;
    const here = hunkAtCaret(state);
    const { head } = state.selection.main;
    const index = here
      ? hunks.indexOf(here) + direction
      : direction > 0
        ? hunks.findIndex((h) => h.from > head)
        : hunks.findLastIndex((h) => h.from < head);
    if (hunks[index]) return jump(editor.view, targetOf(state, hunks[index]));
  }
  // Its own changes come first, also while the editor has not been told of them yet.
  const file = path ? useReview.getState().files.get(path) : undefined;
  if (editor && file && file.hunks > 0 && editor.view.state.field(reviewField, false)?.revision !== file.revision)
    return openAt(file.path, direction > 0 ? "first" : "last");
  const next = adjacent(path, direction);
  if (next) return openAt(next, direction > 0 ? "first" : "last");
  // The only file: round to its other end.
  if (editor && hunks.length) jump(editor.view, targetOf(editor.view.state, hunks.at(direction > 0 ? 0 : -1)!));
}

/** The first pending hunk of the next or previous file. */
export async function goToFile(direction: 1 | -1, editor: Reviewing | null = activeEditor()) {
  const next = adjacent(editor ? queuePath(editor.ctx.path) : undefined, direction);
  if (next) await openAt(next, "first");
}

/**
 * Where Keep or Undo of `hunk` (the whole file without one) leads, worked out before it, so the
 * hunk acted on counts and not the caret. `here` when it stays in this editor. The move is made
 * only if the user has done nothing since; `stop` it in any case.
 */
export function planAfter(view: EditorView, path: string, hunk?: ReviewHunk) {
  const hunks = reviewHunks(view.state);
  const index = hunk ? hunks.findIndex((h) => h.from === hunk.from && h.to === hunk.to) : -1;
  const next = index < 0 ? undefined : hunks[index + 1];
  const target = next && targetOf(view.state, next);
  const file = next ? undefined : adjacent(queuePath(path), 1);
  // Only the files left to decide in this one, above the hunk, are the end of the queue's round.
  const first = !next && !file && index > 0 ? targetOf(view.state, hunks[0]!) : undefined;
  const watch = watchUser(path, view);
  return {
    here: !!(target ?? first),
    accept: watch.accept,
    restart: watch.restart,
    stop: watch.stop,
    /** `shift`: how much longer the text before the next hunk has become. */
    go: async (shift = 0) => {
      if (!watch.untouched()) return;
      if (target) jump(view, { pos: target.pos + shift, from: target.from + shift, to: target.to + shift });
      else if (first) jump(view, first);
      else if (file)
        await openAt(file, "first").catch((e: unknown) => {
          const body = (e as { message?: string }).message ?? String(e);
          notifications().notify({ level: "warning", title: "Couldn't open the next file with agent changes", body });
        });
    },
  };
}
