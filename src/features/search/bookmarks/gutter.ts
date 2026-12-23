/**
 * Bookmark gutter: a narrow CodeMirror gutter with a marker per bookmarked
 * line (the mnemonic's letter / digit for mnemonic bookmarks). Markers map
 * through edits, and moved lines are written back to the store so bookmarks
 * follow the code. ⌘-click (Ctrl-click) in the gutter toggles a bookmark, as
 * in IDEA.
 */
import { invertedEffects } from "@codemirror/commands";
import { RangeSet, StateEffect, StateField, type Extension, type Text, type Transaction } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, gutter, type ViewUpdate } from "@codemirror/view";
import { emptyGutterSpacer, remoteChange } from "@/editor/api";
import { hasPrimaryModifier } from "@/platform/keymap";
import { tx } from "@/platform/i18n";
import { iconMarkup } from "@/ui";
import { bookmarkLabel, clip, replaced, sortBookmarks, updateBookmarks, useBookmarks, type Bookmark } from "./store";

const ICON_SIZE = "var(--openidea-gutter-icon-size, 14px)";

class BookmarkMarker extends GutterMarker {
  constructor(
    readonly mnemonic: string | null,
    readonly label: string,
  ) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof BookmarkMarker && other.mnemonic === this.mnemonic && other.label === this.label;
  }
  override toDOM() {
    if (this.mnemonic) {
      const el = document.createElement("span");
      el.className = "cm-openidea-bookmarkMnemonic";
      el.textContent = this.mnemonic;
      el.setAttribute("aria-label", tx`Bookmark ${this.mnemonic}: ${this.label}`);
      el.title = this.label;
      return el;
    }
    const el = document.createElement("span");
    el.className = "cm-openidea-bookmarkMarker";
    el.setAttribute("aria-label", tx`Bookmark: ${this.label}`);
    el.title = this.label;
    el.innerHTML = iconMarkup("bookmark", 14, "cm-openidea-bookmark") ?? "";
    return el;
  }
}

class SpacerMarker extends GutterMarker {
  override toDOM() {
    const el = document.createElement("span");
    el.style.display = "inline-block";
    el.style.width = ICON_SIZE;
    return el;
  }
}

const spacer = new SpacerMarker();

const setMarks = StateEffect.define<readonly Bookmark[]>();

/** Marks Undo and Redo of a change the backend made. */
const remoteHistory = StateEffect.define<null>();
const isRemote = (tr: Transaction) => !!tr.annotation(remoteChange) || tr.effects.some((e) => e.is(remoteHistory));

/** Texts a bookmark remembers its line in: a file that is reloaded all the time would add more forever. */
const MAX_WAS = 8;

/** Identifies a document's whole text. */
function contentKey(doc: Text): string {
  const text = doc.toString();
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${doc.length}:${h >>> 0}`;
}

/** Puts bookmarks back on the line they had in this very text before a reload replaced it. */
function bringBack(bookmarks: readonly Bookmark[], doc: Text): readonly Bookmark[] {
  const length = `${doc.length}:`;
  if (!bookmarks.some((b) => b.was?.some((w) => w.doc.startsWith(length)))) return bookmarks;
  const key = contentKey(doc);
  return bookmarks.map((b) => {
    const there = b.was?.find((w) => w.doc === key && w.line < doc.lines);
    if (!there) return b;
    const { lost: _, adrift: __, ...rest } = b;
    const text = clip(doc.line(there.line + 1).text);
    return replaced(b, { ...rest, line: there.line, text, was: b.was!.filter((w) => w !== there) });
  });
}

function build(doc: Text, stored: readonly Bookmark[]) {
  const bookmarks = bringBack(stored, doc);
  const seen = new Set<number>();
  const ranges = bookmarks
    .filter((m) => !m.lost && m.line >= 0 && m.line < doc.lines && !seen.has(m.line) && seen.add(m.line))
    .sort((a, b) => a.line - b.line)
    .map((m) =>
      new BookmarkMarker(m.mnemonic ?? null, bookmarkLabel(m) || tx("(empty line)")).range(doc.line(m.line + 1).from),
    );
  return { bookmarks, markers: RangeSet.of(ranges) };
}

/**
 * Bookmarks after `tr`. The user deleting a line deletes its bookmark; a reload only makes it `lost`, since the text
 * can come back (IDEA's InvalidBookmark).
 */
function moveBookmarks(bookmarks: readonly Bookmark[], tr: Transaction): readonly Bookmark[] {
  if (bookmarks.length === 0) return bookmarks;
  const { doc } = tr.startState;
  const { changes, newDoc } = tr;
  const remote = isRemote(tr);
  const key = remote ? contentKey(doc) : "";
  const removals: { from: number; to: number }[] = [];
  const gaps: { from: number; to: number; shrinks: boolean }[] = [];
  changes.iterChanges((from, to, _fromB, _toB, insert) => {
    if (from < to) gaps.push({ from, to, shrinks: doc.lineAt(to).number - doc.lineAt(from).number >= insert.lines });
    if (from < to && insert.lines === 1) removals.push({ from, to });
  });
  // New line → the line its bookmark was on. Two bookmarks of one line (a rename can leave them) both stay.
  const seen = new Map<number, number>();
  const moved: Bookmark[] = [];
  for (const bookmark of bookmarks) {
    if (bookmark.lost || bookmark.line < 0 || bookmark.line >= doc.lines) {
      moved.push(bookmark);
      continue;
    }
    const line = doc.line(bookmark.line + 1);
    // A line disappears when deletion covers its text and a line break.
    // An empty line uses its following break, so deleting its predecessor leaves it intact.
    const removed = removals.some(
      ({ from, to }) => from <= line.from && to >= line.to && (to > line.to || (line.length > 0 && from < line.from)),
    );
    const next = newDoc.lineAt(changes.mapPos(line.from, 1));
    const gone = removed || (seen.get(next.number) ?? bookmark.line) !== bookmark.line;
    if (gone && !remote) continue;
    const was = bookmark.adrift
      ? bookmark.was
      : [...(bookmark.was ?? []), { doc: key, line: bookmark.line }].slice(-MAX_WAS);
    let kept = remote ? replaced(bookmark, { ...bookmark, was }) : bookmark;
    if (gone) {
      moved.push(replaced(kept, { ...kept, lost: true }));
      continue;
    }
    seen.set(next.number, bookmark.line);
    // A line start inside a changed range maps to the range's end, and a line whose end went away is joined with a
    // later one: with another text there, that place is a guess.
    if (
      remote &&
      clip(next.text) !== clip(line.text) &&
      gaps.some(
        ({ from, to, shrinks }) =>
          (from < line.from && line.from < to) || (shrinks && from >= line.from && from <= line.to && line.to < to),
      )
    )
      kept = replaced(kept, { ...kept, adrift: true });
    const number = next.number - 1;
    moved.push(number === bookmark.line ? kept : replaced(kept, { ...kept, line: number, text: clip(next.text) }));
  }
  return moved;
}

const sameBookmarks = (a: readonly Bookmark[], b: readonly Bookmark[]) =>
  a.length === b.length &&
  a.every((mark, i) => {
    const other = b[i]!;
    return (
      mark === other ||
      (mark.path === other.path &&
        mark.line === other.line &&
        mark.text === other.text &&
        mark.lost === other.lost &&
        mark.adrift === other.adrift &&
        mark.was === other.was &&
        mark.mnemonic === other.mnemonic &&
        mark.description === other.description &&
        mark.list === other.list &&
        mark.created === other.created)
    );
  });

const fileBookmarks = (list: readonly Bookmark[], path: string) => list.filter((b) => b.path === path);

/** The 0-based line of a click in the gutter, or null outside it. */
function gutterLine(view: EditorView, e: MouseEvent): number | null {
  const t = e.target as HTMLElement | null;
  if (!t?.closest?.(".cm-gutters") || t.closest(".cm-foldGutter")) return null;
  const block = view.lineBlockAtHeight(e.clientY - view.documentTop);
  return block ? view.state.doc.lineAt(block.from).number - 1 : null;
}

export function bookmarkGutter(path: string, toggle: (line: number) => void): Extension {
  const stored = () => fileBookmarks(useBookmarks.getState().items, path);
  /** What the store had when this tab last had a view: a hidden one without a view follows reloads in its state only. */
  let known: readonly Bookmark[] = [];
  const field = StateField.define<ReturnType<typeof build>>({
    create: (state) => build(state.doc, (known = stored())),
    update(value, tr) {
      const effect = tr.effects.find((e) => e.is(setMarks));
      if (effect) return build(tr.newDoc, effect.value);
      return tr.docChanged ? build(tr.newDoc, moveBookmarks(value.bookmarks, tr)) : value;
    },
  });

  const sync = ViewPlugin.fromClass(
    class {
      private unsub: () => void;
      private pending = false;
      private destroyed = false;
      constructor(private readonly view: EditorView) {
        this.unsub = useBookmarks.subscribe((s, prev) => {
          if (s.items === prev.items) return;
          const want = fileBookmarks(s.items, path);
          if (sameBookmarks(want, fileBookmarks(prev.items, path))) return;
          if (!sameBookmarks(want, this.view.state.field(field).bookmarks)) {
            this.view.dispatch({ effects: setMarks.of(want) });
          }
        });
        // Bookmarks may have changed while this editor was being created, or moved while it had no view.
        if (!sameBookmarks(stored(), view.state.field(field).bookmarks)) {
          queueMicrotask(() => {
            if (this.destroyed) return;
            if (!sameBookmarks(stored(), known)) view.dispatch({ effects: setMarks.of(stored()) });
            this.publish();
          });
        }
        // Capture phase: runs before the breakpoint gutter's click handler, which ⌘-click must not reach.
        view.dom.addEventListener("mousedown", this.onMouseDown, true);
      }
      onMouseDown = (e: MouseEvent) => {
        if (e.button !== 0 || !hasPrimaryModifier(e) || e.shiftKey || e.altKey) return;
        const line = gutterLine(this.view, e);
        if (line == null) return;
        e.preventDefault();
        e.stopPropagation();
        toggle(line);
      };
      update(u: ViewUpdate) {
        if (!u.docChanged || this.pending) return;
        if (sameBookmarks(u.startState.field(field).bookmarks, u.state.field(field).bookmarks)) return;
        this.pending = true;
        // Write back after the update cycle (dispatching inside update is not allowed).
        queueMicrotask(() => {
          this.pending = false;
          // A hidden tab keeps its view, detached: a reload reaches it there.
          if (!this.destroyed) this.publish();
        });
      }
      private publish() {
        const marks = this.view.state.field(field).bookmarks;
        if (sameBookmarks(marks, stored())) return;
        updateBookmarks((list) => sortBookmarks([...list.filter((b) => b.path !== path), ...marks]));
      }
      destroy() {
        this.destroyed = true;
        known = stored();
        this.unsub();
        this.view.dom.removeEventListener("mousedown", this.onMouseDown, true);
      }
    },
  );

  return [
    field,
    sync,
    invertedEffects.of((tr) => (tr.docChanged && isRemote(tr) ? [remoteHistory.of(null)] : [])),
    gutter({
      class: "cm-openidea-bookmarks",
      markers: (v) => v.state.field(field).markers,
      // Reserve the bookmark's width only while this file has bookmarks.
      initialSpacer: () => emptyGutterSpacer,
      updateSpacer: (_spacer, u) => (u.state.field(field).markers.size ? spacer : emptyGutterSpacer),
    }),
    theme,
  ];
}

const theme = EditorView.baseTheme({
  ".cm-openidea-bookmarks .cm-gutterElement": {
    display: "flex",
    alignItems: "center",
    // Spare width stays left of the bookmark, which sits next to the code.
    justifyContent: "flex-end",
  },
  // Not on the empty spacer, so the column collapses fully in files without bookmarks.
  ".cm-openidea-bookmarks .cm-gutterElement:not(:empty)": { padding: "0 2px" },
  ".cm-openidea-bookmarkMarker": { display: "inline-flex", alignItems: "center" },
  ".cm-openidea-bookmark, .cm-openidea-bookmarkMnemonic": { width: ICON_SIZE, height: ICON_SIZE },
  ".cm-openidea-bookmarkMnemonic": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
    borderRadius: "2px",
    border: "1px solid var(--accent)",
    color: "var(--fg-strong)",
    background: "var(--accent-soft)",
    fontFamily: "var(--openidea-editor-font, var(--font-mono))",
    fontSize: `calc(${ICON_SIZE} * 0.75)`,
    fontWeight: "400",
    lineHeight: "1",
  },
});
