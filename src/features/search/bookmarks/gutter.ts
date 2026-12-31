/**
 * Bookmark gutter: a narrow CodeMirror gutter with a marker per bookmarked
 * line (the mnemonic's letter / digit for mnemonic bookmarks). Markers map
 * through edits, and moved lines are written back to the store so bookmarks
 * follow the code. ⌘-click (Ctrl-click) in the gutter toggles a bookmark, as
 * in IDEA.
 */
import { RangeSet, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, gutter } from "@codemirror/view";
import { emptyGutterSpacer, lineMarks, type LineMarkStore } from "@/editor/api";
import { followClosedFiles } from "@/editor/core/markedFiles";
import { hasPrimaryModifier } from "@/platform/keymap";
import { clip, sameLineMark } from "@/platform/lineMark";
import { tx } from "@/platform/i18n";
import { iconMarkup } from "@/ui";
import { bookmarkLabel, replaced, sortBookmarks, updateBookmarks, useBookmarks, type Bookmark } from "./store";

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

function buildMarkers(doc: Text, bookmarks: readonly Bookmark[]) {
  const seen = new Set<number>();
  const ranges = bookmarks
    .filter((m) => !m.lost && m.line >= 0 && m.line < doc.lines && !seen.has(m.line) && seen.add(m.line))
    .sort((a, b) => a.line - b.line)
    .map((m) =>
      new BookmarkMarker(m.mnemonic ?? null, bookmarkLabel(m) || tx("(empty line)")).range(doc.line(m.line + 1).from),
    );
  return RangeSet.of(ranges);
}

const sameBookmark = (a: Bookmark, b: Bookmark) =>
  a.path === b.path &&
  sameLineMark(a, b) &&
  a.text === b.text &&
  a.mnemonic === b.mnemonic &&
  a.description === b.description &&
  a.list === b.list &&
  a.created === b.created;

const fileBookmarks = (list: readonly Bookmark[], path: string) => list.filter((b) => b.path === path);

/** The 0-based line of a click in the gutter, or null outside it. */
function gutterLine(view: EditorView, e: MouseEvent): number | null {
  const t = e.target as HTMLElement | null;
  if (!t?.closest?.(".cm-gutters") || t.closest(".cm-foldGutter")) return null;
  const block = view.lineBlockAtHeight(e.clientY - view.documentTop);
  return block ? view.state.doc.lineAt(block.from).number - 1 : null;
}

const bookmarkMarks = (path: string): LineMarkStore<Bookmark> => ({
  key: `bookmarks:${path}`,
  read: () => fileBookmarks(useBookmarks.getState().items, path),
  write: (own) => updateBookmarks((list) => sortBookmarks([...list.filter((b) => b.path !== path), ...own])),
  subscribe: (changed) => useBookmarks.subscribe((s, prev) => s.items !== prev.items && changed()),
  same: sameBookmark,
  update: (b, patch, text) => replaced(b, { ...b, ...patch, ...(text === undefined ? {} : { text: clip(text) }) }),
});

/** Bookmarks also follow their lines in files that have no editor. */
export const followClosedBookmarks = () =>
  followClosedFiles<Bookmark>({
    paths: () => useBookmarks.getState().items.map((b) => b.path),
    marks: bookmarkMarks,
    subscribe: (changed) => useBookmarks.subscribe((s, prev) => s.items !== prev.items && changed()),
  });

export function bookmarkGutter(path: string, toggle: (line: number) => void): Extension {
  const marks = lineMarks(bookmarkMarks(path));
  const field = StateField.define<RangeSet<BookmarkMarker>>({
    create: (state) => buildMarkers(state.doc, state.field(marks.field)),
    update: (value, tr) =>
      tr.docChanged || tr.startState.field(marks.field, false) !== tr.state.field(marks.field)
        ? buildMarkers(tr.newDoc, tr.state.field(marks.field))
        : value,
  });

  const clicks = ViewPlugin.fromClass(
    class {
      constructor(private readonly view: EditorView) {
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
      destroy() {
        this.view.dom.removeEventListener("mousedown", this.onMouseDown, true);
      }
    },
  );

  return [
    marks.extension,
    field,
    clicks,
    gutter({
      class: "cm-openidea-bookmarks",
      markers: (v) => v.state.field(field),
      // Reserve the bookmark's width only while this file has bookmarks.
      initialSpacer: () => emptyGutterSpacer,
      updateSpacer: (_spacer, u) => (u.state.field(field).size ? spacer : emptyGutterSpacer),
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
