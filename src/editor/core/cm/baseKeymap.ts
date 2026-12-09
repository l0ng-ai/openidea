/**
 * CodeMirror's default keymap minus the bindings that clash with IntelliJ IDEA.
 * Those keys belong to IDE actions instead (keymaps in `platform/keymaps/`):
 * ⌘/Ctrl+Enter is Split Line, Ctrl+M / ⌃L Scroll to Center, Ctrl+[ / ] code
 * block navigation, ⌥⌘↑↓ / Ctrl+Alt+↑↓ Previous / Next Occurrence.
 * Line up / down (with ⇧ too) keep the caret's visible column (`verticalMotion`).
 * With sticky selection on, a caret move runs its ⇧ variant.
 */
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { keymap, type Command, type KeyBinding } from "@codemirror/view";
import {
  addCursorAbove,
  addCursorBelow,
  cursorLineDown as cmCursorLineDown,
  cursorLineUp as cmCursorLineUp,
  defaultKeymap,
  historyKeymap,
  indentLess,
  indentMore,
  insertBlankLine,
  redo,
  selectLine,
  selectLineDown as cmSelectLineDown,
  selectLineUp as cmSelectLineUp,
  toggleTabFocusMode,
} from "@codemirror/commands";
import { isEditorActionKey } from "@/platform/keymap";
import { stickyMove } from "./stickySelection";
import { cursorLineDown, cursorLineUp, selectLineDown, selectLineUp } from "./verticalMotion";

const DROPPED = new Set<unknown>([
  insertBlankLine, // Mod-Enter
  toggleTabFocusMode, // Ctrl-m / Shift-Alt-m
  selectLine, // Alt-l / Ctrl-l
  addCursorAbove, // Mod-Alt-ArrowUp
  addCursorBelow, // Mod-Alt-ArrowDown
  indentLess, // Mod-[
  indentMore, // Mod-]
]);

const VERTICAL = new Map<Command | undefined, Command>([
  [cmCursorLineUp, cursorLineUp],
  [cmCursorLineDown, cursorLineDown],
  [cmSelectLineUp, selectLineUp],
  [cmSelectLineDown, selectLineDown],
]);

const vertical = (b: KeyBinding): KeyBinding =>
  VERTICAL.has(b.run) || VERTICAL.has(b.shift)
    ? { ...b, run: VERTICAL.get(b.run) ?? b.run, shift: VERTICAL.get(b.shift) ?? b.shift }
    : b;

export const editorHistoryKeymap: readonly KeyBinding[] = [
  ...historyKeymap,
  // IDEA's Windows Redo is Ctrl+Shift+Z (Ctrl+Y is Delete Line); CodeMirror only binds it on macOS and Linux.
  { win: "Ctrl-Shift-z", run: redo, preventDefault: true },
];

export const editorBaseKeymap: readonly KeyBinding[] = [
  ...defaultKeymap
    .filter((b) => !DROPPED.has(b.run))
    .map(vertical)
    .map(stickyMove),
  ...editorHistoryKeymap,
];

/** The last keystroke CodeMirror ran its bindings for, if the IDE keymap gives it to an editor action. */
let editorActionKey: KeyboardEvent | null = null;

/** Only while that keystroke is dispatched: edits from anything else go through. */
const editorActionKeyDown = () => !!editorActionKey && editorActionKey.eventPhase !== Event.NONE;

/**
 * For an editor outside the editor tabs (previews, diff panes): a key the IDE keymap gives to an
 * editor action never edits the text through CodeMirror's own command for that key. The keyboard
 * dispatcher runs that action first where it works on the pane (`embeddedEditorFocus`,
 * `diffEditorFocus`); where it needs the file editor, the key edits nothing. In IntelliJ IDEA's
 * macOS keymap ⌥↑ is Extend Selection, so CodeMirror's Move Line Up must not run instead.
 * Commands that only move the caret or open CodeMirror's search still run.
 */
export const embeddedEditorKeys: Extension = [
  Prec.highest(
    keymap.of([
      {
        // `any` runs before the bindings of every key, once per keystroke.
        any: (_view, event) => {
          editorActionKey = isEditorActionKey(event) ? event : null;
          return false;
        },
      },
      // Undo, redo and Undo Selection skip transaction filters, so their keys are held back here
      // (Ctrl+U is Go to Super Method and Ctrl+Y Delete Line in IntelliJ IDEA's Windows keymap).
      ...editorHistoryKeymap.map(({ key, mac, win, linux }) => ({ key, mac, win, linux, run: editorActionKeyDown })),
    ]),
  ),
  EditorState.transactionFilter.of((tr) => (tr.docChanged && editorActionKeyDown() ? [] : tr)),
];
