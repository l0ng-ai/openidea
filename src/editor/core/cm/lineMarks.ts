/**
 * Marks that a store keeps on a file's lines (bookmarks, breakpoints). Every editor of the file moves its own copy
 * through edits, also while its tab is hidden, and writes it back to the store.
 *
 * The backend replacing the text (a file reloaded from disk) is not the user deleting lines: a mark whose line it takes
 * away is only `lost`, and is back on its line when the file has a text again that the mark was on a line in.
 */
import { invertedEffects } from "@codemirror/commands";
import {
  EditorState,
  StateEffect,
  StateField,
  type ChangeSpec,
  type Extension,
  type Text,
  type Transaction,
} from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { mirroredChange, remoteChange } from "@/editor/api";
import { clip, type LineMark } from "@/platform/lineMark";
import { carriedLines } from "../sync/diff";
import { mapLineStart } from "./iconArea";

/** Marks Undo and Redo of a change the backend made. */
const remoteHistory = StateEffect.define<null>();
export const isRemote = (tr: Transaction) =>
  !!tr.annotation(remoteChange) || tr.effects.some((e) => e.is(remoteHistory));
const markRemoteHistory = invertedEffects.of((tr) => (tr.docChanged && isRemote(tr) ? [remoteHistory.of(null)] : []));

/** Texts a mark remembers its line in: a file that is reloaded all the time would add more forever. */
const MAX_WAS = 8;

/** Identifies a document's whole text. */
export function contentKey(doc: Text): string {
  const text = doc.toString();
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${doc.length}:${h >>> 0}`;
}

/** What `mark` remembers once `doc`, which it is on a line of, is replaced. A guess makes room first. */
function remember(mark: LineMark, doc: string): NonNullable<LineMark["was"]> {
  const was = [...(mark.was ?? []), { doc, line: mark.line, ...(mark.adrift ? { guess: true as const } : {}) }];
  if (was.length > MAX_WAS)
    was.splice(
      Math.max(
        0,
        was.findIndex((w) => w.guess),
      ),
      1,
    );
  return was;
}

export interface LineMarkStore<T extends LineMark> {
  /** Names these marks of this file. */
  key: string;
  /** The file's marks. */
  read(): readonly T[];
  write(marks: readonly T[]): void;
  /** Calls `changed` when the file's marks may have changed. */
  subscribe(changed: () => void): () => void;
  same(a: T, b: T): boolean;
  /** `mark` with `patch`; `text` is its line's text when that is another line than before. */
  update(mark: T, patch: Partial<LineMark>, text?: string): T;
  /** The marks after an edit of the user's; without it, deleting a line deletes its mark. */
  edit?(marks: readonly T[], tr: Transaction): readonly T[];
  /**
   * A line has at most one mark: another one that comes back to it stays lost. After a reload, a mark is where its line
   * went (`carriedLines`), or lost, rather than at a place that may be another line's.
   */
  onePerLine?: boolean;
  /**
   * After a reload too, a mark is where its line went. One whose line is gone stays at the place left of it, as the line
   * isn't what it works by. Without `onePerLine`, marks that come together there all stay.
   */
  keepsPlace?: boolean;
}

/**
 * Puts marks back on the line they had in this very text before a reload replaced it. After an edit of the user's
 * (`edited`), `store.edit` has the say about those on a line: they are where it put them in this text.
 */
function bringBack<T extends LineMark>(
  marks: readonly T[],
  doc: Text,
  store: LineMarkStore<T>,
  edited = false,
): readonly T[] {
  const length = `${doc.length}:`;
  if (!marks.some((m) => m.was?.some((w) => w.doc.startsWith(length)))) return marks;
  const key = contentKey(doc);
  const there = marks.map((m) => m.was?.find((w) => w.doc === key && w.line < doc.lines));
  const editHasSay = (m: T) => edited && m.adrift !== "stored";
  const back = (m: T, place: { line: number; guess?: true }) => {
    // Its line is known here, so where it was guessed to be elsewhere can be told from here.
    const was = m.was!.filter((w) => w !== place && (place.guess || !w.guess));
    if (editHasSay(m) && store.edit && !m.lost) return store.update(m, { was });
    return store.update(
      m,
      { line: place.line, lost: undefined, adrift: place.guess && "stored", was },
      place.guess ? undefined : doc.line(place.line + 1).text,
    );
  };
  if (!store.onePerLine) return marks.map((m, i) => (there[i] ? back(m, there[i]) : m));
  const taken = new Set<number>();
  const take = (line: number) => !taken.has(line) && !!taken.add(line);
  const out = [...marks];
  // The known lines of marks that are on one come first, then the other marks on a line, then those coming back.
  for (const [i, m] of marks.entries())
    if (!m.lost && there[i] && take(editHasSay(m) ? m.line : there[i].line)) out[i] = back(m, there[i]);
  for (const [i, m] of marks.entries())
    if (!m.lost && out[i] === m && !take(m.line)) out[i] = store.update(m, { lost: true });
  for (const [i, m] of marks.entries()) if (m.lost && there[i] && take(there[i].line)) out[i] = back(m, there[i]);
  return out;
}

/** The marks after `tr`: a line the user deletes takes its mark with it, one a reload takes away loses it. */
function moveMarks<T extends LineMark>(marks: readonly T[], tr: Transaction, store: LineMarkStore<T>): readonly T[] {
  if (marks.length === 0) return marks;
  const { doc } = tr.startState;
  const { changes, newDoc } = tr;
  const remote = isRemote(tr);
  if (!remote && store.edit) return store.edit(marks, tr);
  const key = remote ? contentKey(doc) : "";
  const removals: { from: number; to: number }[] = [];
  const gaps: { from: number; to: number; shrinks: boolean }[] = [];
  changes.iterChanges((from, to, _fromB, _toB, insert) => {
    if (from < to) gaps.push({ from, to, shrinks: doc.lineAt(to).number - doc.lineAt(from).number >= insert.lines });
    if (from < to && insert.lines === 1) removals.push({ from, to });
  });
  const carried = remote && (store.onePerLine || store.keepsPlace) ? carriedLines(doc, changes, newDoc) : null;
  const share = store.keepsPlace && !store.onePerLine;
  // New line → the line its mark was on. Two marks of one line (a rename can leave two bookmarks) both stay.
  const seen = new Map<number, number>();
  const moved: T[] = [];
  for (const mark of marks) {
    if (mark.lost || mark.line < 0 || mark.line >= doc.lines) {
      moved.push(mark);
      continue;
    }
    const line = doc.line(mark.line + 1);
    // A line disappears when deletion covers its text and a line break.
    // An empty line uses its following break, so deleting its predecessor leaves it intact.
    const removed = removals.some(
      ({ from, to }) => from <= line.from && to >= line.to && (to > line.to || (line.length > 0 && from < line.from)),
    );
    const at = carried?.(mark.line);
    const next = at == null ? newDoc.lineAt(mapLineStart(tr, line.from)) : newDoc.line(at + 1);
    const gone =
      (carried ? at === null && !store.keepsPlace : removed) ||
      (!share && (seen.get(next.number) ?? mark.line) !== mark.line);
    if (gone && !remote) continue;
    const was = mark.adrift === true ? mark.was : remember(mark, key);
    let kept = remote ? store.update(mark, { was }) : mark;
    if (gone) {
      moved.push(store.update(kept, { lost: true }));
      continue;
    }
    seen.set(next.number, mark.line);
    // A line start inside a changed range maps to the range's end, and a line whose end went away is joined with a
    // later one: with another text there, that place is a guess.
    if (
      remote &&
      !carried &&
      !mark.adrift &&
      clip(next.text) !== clip(line.text) &&
      gaps.some(
        ({ from, to, shrinks }) =>
          (from < line.from && line.from < to) || (shrinks && from >= line.from && from <= line.to && line.to < to),
      )
    )
      kept = store.update(kept, { adrift: true });
    const number = next.number - 1;
    moved.push(
      number === mark.line
        ? kept
        : store.update(kept, { line: number }, mark.adrift === "stored" ? undefined : next.text),
    );
  }
  return moved;
}

/** An editor is writing its marks to a store: the other editors of the file are about to move theirs too. */
let writing = false;

const sameMarks = <T extends LineMark>(a: readonly T[], b: readonly T[], store: LineMarkStore<T>) =>
  a.length === b.length && a.every((mark, i) => mark === b[i] || store.same(mark, b[i]!));

/** How many editors move the marks of a store, by its `key`. */
const editors = new Map<string, number>();

const reloaded = (doc: Text, changes: ChangeSpec, remote = true) =>
  EditorState.create({ doc }).update({ changes, annotations: remote ? remoteChange.of(true) : undefined });

/** Moves the marks of a file that no editor moves. */
export function moveStoredMarks<T extends LineMark>(
  store: LineMarkStore<T>,
  before: Text,
  changes: ChangeSpec,
  remote: boolean,
): void {
  const marks = editors.has(store.key) ? [] : store.read();
  if (!marks.length) return;
  const tr = reloaded(before, changes, remote);
  const next = bringBack(moveMarks(marks, tr, store), tr.newDoc, store, !remote);
  if (!sameMarks(marks, next, store)) store.write(next);
}

/**
 * Marks as they were saved meet the text `doc`. If that isn't the one they are on lines of, of which only the `key` is
 * known, they stay at these line numbers, and are back on their lines when the file has that text again.
 */
export function meetStoredMarks<T extends LineMark>(store: LineMarkStore<T>, key: string | undefined, doc: Text): void {
  const marks = store.read();
  if (!marks.length) return;
  const known = !key || key === contentKey(doc);
  const stored = marks.map((m) =>
    known || m.lost || m.adrift === true || m.was?.some((w) => w.doc === key)
      ? m
      : store.update(m, { was: remember(m, key), adrift: "stored" }),
  );
  const next = bringBack(stored, doc, store);
  if (!sameMarks(marks, next, store)) store.write(next);
}

/** Moves those that met another text by `meetStoredMarks`, now that the `changes` to it are known, also under an editor. */
export function findStoredMarks<T extends LineMark>(store: LineMarkStore<T>, before: Text, changes: ChangeSpec): void {
  const marks = store.read();
  const key = contentKey(before);
  const from = marks.map((m) => (m.lost || m.adrift !== "stored" ? undefined : m.was?.find((w) => w.doc === key)));
  const known = marks.flatMap((m, i) => {
    const place = from[i];
    if (!place || place.guess) return [];
    return [
      store.update(m, { line: place.line, adrift: undefined, was: m.was!.filter((w) => w !== place && !w.guess) }),
    ];
  });
  if (!known.length) return;
  const tr = reloaded(before, changes);
  // A reload keeps each of them, in this order.
  const moved = [...moveMarks(known, tr, store)];
  const others = marks.filter((_, i) => !from[i] || from[i].guess);
  const taken = new Set(store.onePerLine ? others.flatMap((m) => (m.lost ? [] : [m.line])) : []);
  const next = marks.map((m, i) => {
    if (!from[i] || from[i].guess) return m;
    const mark = moved.shift()!;
    return !mark.lost && taken.has(mark.line) ? store.update(mark, { lost: true }) : mark;
  });
  store.write(bringBack(next, tr.newDoc, store));
}

/** The marks of the edited file, moved with its text and kept in step with `store`. */
export function lineMarks<T extends LineMark>(
  store: LineMarkStore<T>,
): { field: StateField<readonly T[]>; extension: Extension } {
  const setMarks = StateEffect.define<readonly T[]>();
  const same = (a: readonly T[], b: readonly T[]) => sameMarks(a, b, store);
  /** What the store had when this tab last had a view: without one, `moveStoredMarks` moves the store's. */
  let known: readonly T[] = [];
  const field = StateField.define<readonly T[]>({
    create: (state) => bringBack((known = store.read()), state.doc, store),
    update(value, tr) {
      const effect = tr.effects.find((e) => e.is(setMarks));
      if (effect) return bringBack(effect.value, tr.newDoc, store);
      return tr.docChanged ? bringBack(moveMarks(value, tr, store), tr.newDoc, store, !isRemote(tr)) : value;
    },
  });
  const sync = ViewPlugin.fromClass(
    class {
      private unsubscribe: () => void;
      private destroyed = false;
      private last = store.read();
      constructor(private readonly view: EditorView) {
        editors.set(store.key, (editors.get(store.key) ?? 0) + 1);
        this.unsubscribe = store.subscribe(() => {
          // Another file's marks changing must not undo what this editor is about to write.
          const before = this.last;
          this.last = store.read();
          if (same(before, this.last)) return;
          if (writing) queueMicrotask(() => this.pull());
          else this.pull();
        });
        // Marks may have changed while this editor was being created, or moved while it had no view.
        if (!same(store.read(), view.state.field(field)))
          queueMicrotask(() => {
            if (this.destroyed) return;
            if (!same(store.read(), known)) this.pull();
            this.push();
          });
      }
      update(u: ViewUpdate) {
        if (u.startState.field(field) === u.state.field(field)) return;
        // A split pane where the edit was not made only sees the changes (not that they undo a reload): the pane where
        // it was made goes first.
        if (u.transactions.some((tr) => tr.annotation(mirroredChange)))
          queueMicrotask(() => {
            if (!this.destroyed) this.push();
          });
        else this.push();
      }
      private pull() {
        const marks = store.read();
        if (!this.destroyed && !same(marks, this.view.state.field(field)))
          this.view.dispatch({ effects: setMarks.of(marks) });
      }
      private push() {
        const marks = this.view.state.field(field);
        if (same(marks, store.read())) return;
        writing = true;
        try {
          store.write(marks);
        } finally {
          writing = false;
        }
      }
      destroy() {
        this.destroyed = true;
        const others = editors.get(store.key)! - 1;
        if (others) editors.set(store.key, others);
        else editors.delete(store.key);
        known = store.read();
        this.unsubscribe();
      }
    },
  );
  return { field, extension: [field, sync, markRemoteHistory] };
}
