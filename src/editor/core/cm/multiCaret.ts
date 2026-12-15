/** Mouse caret and rectangular selection gestures follow the keymap. */
import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, type MouseSelectionStyle } from "@codemirror/view";
import { bindingsFor, mouseStrokeOf, normalizeBinding } from "@/platform/keymap";
import { blockMouseSelection, blockStyle } from "./columnMode";

/** The selection after a caret click / drag from `anchor` to `head` on top of `start`. */
export function toggleCaret(start: EditorSelection, anchor: number, head: number): EditorSelection {
  if (anchor === head) {
    const hit = start.ranges.findIndex((r) => r.head === head);
    if (hit >= 0) {
      // Clicking an existing caret removes that range — selection and caret
      // together — while other carets remain; with a single range left, the
      // selection collapses to its caret instead of vanishing.
      if (start.ranges.length > 1) {
        const ranges = start.ranges.filter((_, i) => i !== hit);
        const main = hit < start.mainIndex ? start.mainIndex - 1 : Math.min(start.mainIndex, ranges.length - 1);
        return EditorSelection.create(ranges, main);
      }
      return EditorSelection.single(head);
    }
  }
  return start.addRange(EditorSelection.range(anchor, head));
}

/** The button and held modifiers a mouse-gesture check reads. */
type GestureEvent = Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

export function isAddCaretGesture(event: GestureEvent): boolean {
  if (event.button !== 0) return false;
  const stroke = mouseStrokeOf(event);
  return (
    stroke !== null && bindingsFor("editor.addOrRemoveCaret").some((binding) => normalizeBinding(binding) === stroke)
  );
}

/** Whether the event's stroke is bound to the rectangular-selection action, add-caret aside. */
function rectangularStrokeMatches(event: GestureEvent): boolean {
  const stroke = mouseStrokeOf(event);
  return (
    stroke !== null &&
    bindingsFor("editor.createRectangularSelectionOnMouseDrag").some((binding) => normalizeBinding(binding) === stroke)
  );
}

export function isRectangularSelectionGesture(event: GestureEvent): boolean {
  return (event.button === 0 || event.button === 1) && !isAddCaretGesture(event) && rectangularStrokeMatches(event);
}

const addCaretStyle = EditorView.mouseSelectionStyle.of((view, event): MouseSelectionStyle | null => {
  if (!isAddCaretGesture(event)) return null;
  let start = view.state.selection;
  const anchor = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  // The second click of a double-click selects the word under the click with a new
  // caret, the way a plain double-click selects the word for the single caret, and
  // drops the empty caret the first click added at the same position.
  if (event.detail === 2) {
    const word = view.state.wordAt(anchor);
    const range = word ? EditorSelection.range(word.from, word.to) : EditorSelection.cursor(anchor);
    return {
      get() {
        const kept = start.ranges.filter((r) => !(r.empty && r.head === anchor));
        return EditorSelection.create(kept.concat(range), Math.min(start.mainIndex, kept.length));
      },
      update(update) {
        if (update.docChanged) start = start.map(update.changes);
      },
    };
  }
  // The rectangular gesture can share the add-caret stroke (Alt+Button1 in some keymaps).
  // A click toggles the caret; a drag on that shared stroke makes a rectangle instead of a
  // caret range, so the rectangular selection stays reachable when both gestures collide.
  const rectangle = rectangularStrokeMatches(event) ? blockStyle(view, event) : null;
  return {
    get(cur) {
      const head = view.posAtCoords({ x: cur.clientX, y: cur.clientY }, false);
      if (rectangle !== null && head !== anchor) return rectangle.get(cur, false, false);
      return toggleCaret(start, anchor, head);
    },
    update(update) {
      if (update.docChanged) start = start.map(update.changes);
    },
  };
});

/** CodeMirror's in-flight mouse selection; `inputState` is private, so reach it through a cast. */
interface LiveMouseSelection {
  startEvent: MouseEvent;
  lastEvent: MouseEvent;
  style: MouseSelectionStyle;
  select(event: MouseEvent): void;
}

/** The modifiers still held after `event`. A keyup releases the key it reports on, so its own
 * state is dropped there; the remaining modifiers decide. */
function heldModifiers(event: KeyboardEvent): GestureEvent {
  const dropped = event.type === "keyup" ? event.key : null;
  return {
    button: 0,
    ctrlKey: dropped === "Control" ? false : event.ctrlKey,
    altKey: dropped === "Alt" ? false : event.altKey,
    metaKey: dropped === "Meta" ? false : event.metaKey,
    shiftKey: dropped === "Shift" ? false : event.shiftKey,
  };
}

/**
 * CodeMirror picks a drag's selection style at mousedown, so a drag started without the
 * rectangular modifier stays linear even when that modifier is pressed once the drag is
 * under way, and a drag started as Multi-Caret keeps that gesture when a modifier is
 * released mid-drag. Pressing the rectangular modifier, or releasing one so the modifiers
 * left held form the rectangular stroke, swaps the in-flight style to a rectangular
 * selection anchored at the press point. Which modifier counts follows the keymap, not a
 * fixed key.
 */
function swapToRectangularStyle(event: KeyboardEvent, view: EditorView): boolean {
  const held = heldModifiers(event);
  if (!isRectangularSelectionGesture(held)) return false;
  // CM6 keeps the in-flight mouse selection on a private `inputState` the typings don't expose.
  const inputState = view as unknown as { inputState?: { mouseSelection?: LiveMouseSelection | null } };
  const ms = inputState.inputState?.mouseSelection;
  if (!ms || ms.startEvent.button !== 0 || isRectangularSelectionGesture(ms.startEvent)) return false;
  ms.style = blockStyle(view, ms.startEvent, { transform: true });
  ms.select(ms.lastEvent);
  return false;
}

const rectOnModifierChange = EditorView.domEventHandlers({
  keydown: swapToRectangularStyle,
  keyup: swapToRectangularStyle,
});

export const multiCaretMouse: Extension = [
  addCaretStyle,
  // CodeMirror's default (⌘click) would clash with ⌘click navigation.
  EditorView.clickAddsSelectionRange.of(() => false),
  blockMouseSelection(isRectangularSelectionGesture, { additive: true }),
  rectOnModifierChange,
];
