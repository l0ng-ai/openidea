/**
 * CodeMirror's default keymap minus the bindings that clash with IntelliJ IDEA.
 * Those keys belong to IDE actions instead (keymaps in `platform/keymaps/`):
 * ⌘/Ctrl+Enter is Split Line, Ctrl+M / ⌃L Scroll to Center, Ctrl+[ / ] code
 * block navigation, ⌥⌘↑↓ / Ctrl+Alt+↑↓ Previous / Next Occurrence.
 * Line up / down (with ⇧ too) keep the caret's visible column (`verticalMotion`).
 * Enter keeps the indent of a line that has nothing else (`newline`).
 * With sticky selection on, a caret move runs its ⇧ variant.
 */
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { keymap, type Command, type EditorView, type KeyBinding } from "@codemirror/view";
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
  insertNewlineAndIndent,
  redo,
  selectLine,
  selectLineDown as cmSelectLineDown,
  selectLineUp as cmSelectLineUp,
  toggleTabFocusMode,
  undo,
} from "@codemirror/commands";
import { isEditorActionKey } from "@/platform/keymap";
import { guessOs } from "@/platform/osInfo";
import { newlineAndIndent } from "./newline";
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

const REPLACED = new Map<Command | undefined, Command>([
  [insertNewlineAndIndent, newlineAndIndent],
  [cmCursorLineUp, cursorLineUp],
  [cmCursorLineDown, cursorLineDown],
  [cmSelectLineUp, selectLineUp],
  [cmSelectLineDown, selectLineDown],
]);

const replaced = (b: KeyBinding): KeyBinding =>
  REPLACED.has(b.run) || REPLACED.has(b.shift)
    ? { ...b, run: REPLACED.get(b.run) ?? b.run, shift: REPLACED.get(b.shift) ?? b.shift }
    : b;

const standardHistoryKeys: readonly KeyBinding[] = [
  ...historyKeymap,
  // IDEA's Windows Redo is Ctrl+Shift+Z (Ctrl+Y is Delete Line); CodeMirror only binds it on macOS and Linux.
  { win: "Ctrl-Shift-z", run: redo, preventDefault: true },
];

/** WebKitGTK reports keyCode 0 for Cyrillic letters, so CodeMirror's own fallback cannot find Z. */
export function historyLayoutFallback(run: (view: EditorView, redo: boolean) => boolean): KeyBinding {
  return {
    any(view, event) {
      if (
        event.code !== "KeyZ" ||
        !event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.isComposing ||
        event.keyCode !== 0 ||
        guessOs() !== "linux" ||
        !/^\p{L}$/u.test(event.key) ||
        /\p{Script=Latin}/u.test(event.key)
      )
        return false;
      return run(view, event.shiftKey);
    },
  };
}

export function editorHistoryBindings(runUndo: Command, runRedo: Command): readonly KeyBinding[] {
  return [
    ...standardHistoryKeys.map((binding) => {
      if (binding.run === undo) return { ...binding, run: runUndo };
      if (binding.run === redo) return { ...binding, run: runRedo };
      return binding;
    }),
    historyLayoutFallback((view, redo) => {
      (redo ? runRedo : runUndo)(view);
      return true; // Match the ordinary history bindings' preventDefault, even with an empty stack.
    }),
  ];
}

export const editorHistoryKeymap = editorHistoryBindings(undo, redo);

export const editorBaseKeymap: readonly KeyBinding[] = [
  ...defaultKeymap
    .filter((b) => !DROPPED.has(b.run))
    .map(replaced)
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
      ...standardHistoryKeys.map(({ key, mac, win, linux }) => ({ key, mac, win, linux, run: editorActionKeyDown })),
      historyLayoutFallback(editorActionKeyDown),
    ]),
  ),
  EditorState.transactionFilter.of((tr) => (tr.docChanged && editorActionKeyDown() ? [] : tr)),
];
