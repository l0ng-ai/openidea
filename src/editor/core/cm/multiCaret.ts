/** Mouse caret and rectangular selection gestures follow the keymap. */
import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type MouseSelectionStyle } from "@codemirror/view";
import { bindingsFor, mouseStrokeOf, normalizeBinding } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import { blockStyle, isColumnMode } from "./columnMode";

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
  let anchor = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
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
  return dragStyle(
    view,
    event,
    {
      get(cur) {
        const head = view.posAtCoords({ x: cur.clientX, y: cur.clientY }, false);
        return toggleCaret(start, anchor, head);
      },
      update(update) {
        if (!update.docChanged) return;
        anchor = update.changes.mapPos(anchor);
        start = start.map(update.changes);
      },
    },
    true,
  );
});

interface DragStyle extends MouseSelectionStyle {
  rectangular: boolean;
}

const drags = new WeakMap<MouseEvent, DragStyle>();

// Keep both styles anchored at the press. Only the add-caret gesture retains the
// pre-press carets, including when it shares its stroke with rectangular selection.
function dragStyle(view: EditorView, event: MouseEvent, linear: MouseSelectionStyle, add: boolean): DragStyle {
  const block = blockStyle(view, event);
  const shared = add && rectangularStrokeMatches(event);
  const style: DragStyle = {
    rectangular: rectangularStrokeMatches(event),
    get(cur, extend, multiple) {
      if (!style.rectangular || (shared && cur.clientX === event.clientX && cur.clientY === event.clientY))
        return linear.get(cur, extend, multiple);
      return block.get(cur, false, add);
    },
    update(update) {
      block.update(update);
      return linear.update(update);
    },
  };
  drags.set(event, style);
  return style;
}

const rectangularStyle = EditorView.mouseSelectionStyle.of((view, event) => {
  if (!isRectangularSelectionGesture(event)) return null;
  if (event.button !== 0) return blockStyle(view, event);
  let anchor = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  return dragStyle(
    view,
    event,
    {
      get(cur) {
        return EditorSelection.single(anchor, view.posAtCoords({ x: cur.clientX, y: cur.clientY }, false));
      },
      update(update) {
        if (update.docChanged) anchor = update.changes.mapPos(anchor);
      },
    },
    false,
  );
});

/** CodeMirror's in-flight mouse selection; `inputState` is private, so reach it through a cast. */
interface LiveMouseSelection {
  startEvent: MouseEvent;
  lastEvent: MouseEvent;
  dragging: boolean | null;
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

function swapToRectangularStyle(event: KeyboardEvent, view: EditorView): boolean {
  if (!["Alt", "Control", "Meta", "Shift"].includes(event.key)) return false;
  const input = view as unknown as { inputState?: { mouseSelection?: LiveMouseSelection | null } };
  const ms = input.inputState?.mouseSelection;
  // A press inside selected text may be waiting for native drag-and-drop.
  if (
    !ms ||
    ms.dragging !== false ||
    ms.startEvent.button !== 0 ||
    ms.startEvent.detail !== 1 ||
    isColumnMode(view.state)
  )
    return false;
  const rectangular = rectangularStrokeMatches(heldModifiers(event));
  let style = drags.get(ms.startEvent);
  if (!style) {
    if (!rectangular) return false;
    // Keep CodeMirror's original linear style so releasing Alt restores it.
    style = dragStyle(view, ms.startEvent, ms.style, false);
    ms.style = style;
  }
  if (style.rectangular === rectangular) return false;
  style.rectangular = rectangular;
  ms.select(ms.lastEvent);
  return false;
}

const rectOnModifierChange = EditorView.domEventHandlers({
  keydown: swapToRectangularStyle,
  keyup: swapToRectangularStyle,
});

/**
 * On Windows, CodeMirror leaves a rectangular middle-button press inside an existing
 * selection uncancelled (its MouseSelection waits for a native drag that only happens on
 * the primary button), letting WebView2 start middle-click autoscroll (#14274).
 */
const cancelWindowsMiddleAutoscroll = ViewPlugin.fromClass(
  class {
    private readonly onMouseDown: (event: MouseEvent) => void;
    constructor(private readonly view: EditorView) {
      this.onMouseDown = (event: MouseEvent) => {
        if (event.button !== 1 || event.defaultPrevented || usePlatform.getState().os !== "windows") return;
        const input = this.view as unknown as { inputState?: { mouseSelection?: LiveMouseSelection | null } };
        if (input.inputState?.mouseSelection?.startEvent === event) event.preventDefault();
      };
      view.dom.addEventListener("mousedown", this.onMouseDown);
    }
    destroy() {
      this.view.dom.removeEventListener("mousedown", this.onMouseDown);
    }
  },
);

export const multiCaretMouse: Extension = [
  addCaretStyle,
  // CodeMirror's default (⌘click) would clash with ⌘click navigation.
  EditorView.clickAddsSelectionRange.of(() => false),
  rectangularStyle,
  rectOnModifierChange,
  cancelWindowsMiddleAutoscroll,
];
