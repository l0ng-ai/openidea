import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { PopupDocument } from "@/ui/popupDocument";
import { isMacHost } from "@/platform/keymap";
import {
  caretFromDom,
  caretKey,
  caretRect,
  domFromCaret,
  mountedRow,
  moveCaret,
  type CaretPosition,
  type CaretRows,
} from "@/ui/consoleCaret";

export interface ConsoleCaretOptions {
  /** The scrolling output. */
  host: RefObject<HTMLDivElement | null>;
  /** The rows' container, which the caret is drawn in (as its first child). */
  inner: RefObject<HTMLDivElement | null>;
  rows: CaretRows;
  follow: boolean;
  onFollowChange(follow: boolean): void;
  /** Rows a PageUp / PageDown moves. */
  pageRows(): number;
  /** The row at the top of the viewport, where a caret starts when there is none yet. */
  topRow(): number;
  /** Scrolls a row into view; a page move scrolls the view by the `page` rows the caret moved. */
  reveal(row: number, page: number): void;
  /** Pins a pending jump before scrolling and marks the browser selection when it lands. */
  markKeyboardSelection(jump?: { anchor: number; focus: number }): void;
  /** The console's current stay in one document (`useConsoleSelection`): caret state is kept only for it. */
  mount: object;
}

type Span = { anchor: CaretPosition; focus: CaretPosition };

type CaretState = {
  /** The console's stay in one document this state was derived from. */
  mount: object | null;
  /** A move waiting for its row to mount; key repeat moves on from it, not from the stale DOM. */
  pending: Span | null;
  /** Where the keyboard last put the caret (a different selection is the user's own). */
  placed: CaretPosition | null;
  goal: number | null;
  /** The caret sits at the end of the output and stays there as output arrives (IDEA). */
  atEnd: boolean;
  revealSide: boolean;
};
const freshCaret = (mount: object | null): CaretState => ({
  mount,
  pending: null,
  placed: null,
  goal: null,
  atEnd: false,
  revealSide: false,
});

const same = (a: CaretPosition | null | undefined, b: CaretPosition | null | undefined) =>
  a?.row === b?.row && a?.offset === b?.offset;

/** Room kept between the caret and the side of the viewport when scrolling sideways to it. */
const SIDE_MARGIN = 24;

/**
 * The console's caret is the browser's selection (its focus end), so the mouse and the keyboard
 * share it. Movement keys compute the next position over the rows and set the selection; a row
 * that is not mounted yet (PageDown, ⌃End) is scrolled to and selected after the next render.
 */
export function useConsoleCaret(options: ConsoleCaretOptions) {
  const { host, inner, rows } = options;
  // A detached tool window moves the mounted console into its own document.
  const doc = useContext(PopupDocument) ?? document;
  const state = useRef<CaretState>(freshCaret(null));
  /** The caret state, dropped when it was derived from an earlier stay in a document (the panel moved). */
  const live = () => {
    if (state.current.mount !== options.mount) state.current = freshCaret(options.mount);
    return state.current;
  };
  /** The drawn caret: placed directly, as it follows layout rather than state. */
  const caretRef = useRef<HTMLDivElement>(null);

  const selected = (): (Span & { collapsed: boolean }) | null => {
    const el = host.current;
    const selection = el?.ownerDocument.getSelection();
    if (!el || !selection?.focusNode) return null;
    const focus = caretFromDom(el, selection.focusNode, selection.focusOffset);
    if (!focus) return null;
    const anchor = caretFromDom(el, selection.anchorNode, selection.anchorOffset) ?? focus;
    return { anchor, focus, collapsed: selection.isCollapsed };
  };

  const endOf = (): CaretPosition => {
    const last = Math.max(0, rows.count - 1);
    return { row: last, offset: rows.count ? rows.text(last).length : 0 };
  };

  const measure = () => {
    const el = host.current;
    const origin = inner.current;
    const caret = selected();
    const next = el && origin && caret ? caretRect(el, origin, caret.focus) : null;
    const drawn = caretRef.current;
    if (drawn) {
      drawn.hidden = !next;
      if (next) {
        drawn.style.transform = `translate(${next.left}px, ${next.top}px)`;
        drawn.style.height = `${next.height}px`;
      }
    }
    if (!el || !next || !live().revealSide) return;
    live().revealSide = false;
    if (next.left < el.scrollLeft + SIDE_MARGIN) el.scrollTo({ left: Math.max(0, next.left - SIDE_MARGIN) });
    else if (next.left > el.scrollLeft + el.clientWidth - SIDE_MARGIN)
      el.scrollTo({ left: next.left - el.clientWidth + SIDE_MARGIN });
  };

  /** Sets the selection for the pending move once both of its rows are mounted. */
  const apply = () => {
    const el = host.current;
    const move = live().pending;
    if (!el || !move) return;
    // The output was cleared or cut under a move that never landed.
    if (Math.max(move.focus.row, move.anchor.row) >= rows.count) live().pending = null;
    const focusRow = mountedRow(el, move.focus.row);
    const anchorRow = mountedRow(el, move.anchor.row);
    if (!focusRow || !anchorRow) return;
    live().pending = null;
    const anchor = domFromCaret(anchorRow, move.anchor.offset);
    const focus = domFromCaret(focusRow, move.focus.offset);
    options.markKeyboardSelection();
    live().placed = move.focus;
    live().revealSide = true;
    el.ownerDocument.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
  };

  const onSelectionChange = useEffectEvent(() => {
    // A click, a drag or a cleared selection: forget the column and the end of the output.
    if (!live().pending && !same(selected()?.focus, live().placed)) {
      live().placed = null;
      live().goal = null;
      live().atEnd = false;
    }
    measure();
  });
  useEffect(() => {
    const listener = () => onSelectionChange();
    doc.addEventListener("selectionchange", listener);
    return () => doc.removeEventListener("selectionchange", listener);
  }, [doc]);

  // Every render: rows mount and move (new output, folds, soft wrap), so the caret is placed again.
  useLayoutEffect(() => {
    if (live().atEnd && !live().pending && options.follow && rows.count) {
      const caret = selected();
      const end = endOf();
      if (caret?.collapsed && !same(caret.focus, end)) live().pending = { anchor: end, focus: end };
    }
    apply();
    measure();
  });

  /** Handles a caret movement key; returns whether it was one. */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    const key = caretKey(e, isMacHost());
    if (!key || !rows.count) return false;
    e.preventDefault();
    const current = live().pending ?? selected() ?? startSpan();
    const next = moveCaret(rows, current.focus, key.move, options.pageRows(), live().goal);
    live().goal = next.goal;
    const focus = next.position;
    const anchor = key.extend ? current.anchor : focus;
    live().pending = { anchor, focus };
    if (anchor.row !== focus.row) options.markKeyboardSelection({ anchor: anchor.row, focus: focus.row });
    const end = same(focus, endOf());
    live().atEnd = end && !key.extend;
    // Following again drops the selection, so extending one to the end doesn't start it.
    const follow = end && (options.follow || !key.extend);
    if (follow !== options.follow) options.onFollowChange(follow);
    const paged = key.move === "pageUp" || key.move === "pageDown";
    options.reveal(focus.row, paged ? focus.row - current.focus.row : 0);
    apply();
    measure();
    return true;
  };

  /** No caret yet: it is at the end of followed output, else at the top of the viewport. */
  const startSpan = (): Span => {
    const start = options.follow ? endOf() : { row: options.topRow(), offset: 0 };
    return { anchor: start, focus: start };
  };

  /** Typing goes to the input at the end of the output: the caret leaves the output, as in IDEA. */
  const leaveOutput = () => {
    live().pending = null;
    const caret = selected();
    if (!caret?.collapsed) return;
    host.current?.ownerDocument.getSelection()?.removeAllRanges();
    measure();
  };

  return { onKeyDown, caretRef, leaveOutput };
}
