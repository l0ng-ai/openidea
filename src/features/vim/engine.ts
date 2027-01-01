/**
 * The Vim emulation itself (@replit/codemirror-vim), loaded only once Vim mode
 * is turned on: the per-editor extension, OpenIDEA's Ex commands (`:w`, `:q`,
 * `:action`) and applying the rc file.
 */
import { isolateHistory } from "@codemirror/commands";
import { EditorState, Prec, StateEffect, StateField, Transaction, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, runScopeHandlers } from "@codemirror/view";
import { CodeMirror, Vim, getCM, vim } from "@replit/codemirror-vim";
import { adjacentEditor, externalHistory, transientChange, reportInputMode, type EditorDocContext } from "@/editor/api";
import { moveLookup } from "@/editor/lsp/completion";
import { setContext } from "@/platform/context";
import { isImeKey } from "@/platform/ime";
import { strokeOf } from "@/platform/keymap";
import { executeAction, getAction } from "@/platform/actions";
import { showStatusInfo } from "@/workbench/contributions";
import { installClipboardHooks } from "./clipboard";
import { vimJumpHistory } from "./jumpHistory";
import {
  ideActionFor,
  modeAction,
  modeMovedToIde,
  movedToIde,
  VIM_EDITOR_ATTR,
  VIM_MODE_ATTR,
  vimModeOf,
} from "./conflicts";
import { useVimMode, type VimModeState } from "./mode";
import { resolveActionId, type RcCommand, type SetOp } from "./rc";
import { showVimActionList } from "./actionListState";
import {
  defineWindowCommands,
  installWindowKeymaps,
  mapNoremapWindowCommand,
  parseWincmd,
  runWindowCommand,
  windowCommandOfRhs,
} from "./splits";
import { useVimSettings } from "./settings";
import { defineFunctionTextObjects } from "./textObjects";
import { resetLineNumberOptions } from "./lineNumbers";
export { setLineNumberOptionsActive } from "./lineNumbers";

/** Insert/Replace state as seen by transactions (mode changes are queued). */
// Vim's `u` / `Ctrl-R` call CodeMirror's history; an editor that keeps its history elsewhere
// (notebook cells) provides `externalHistory` and gets those keys too.
for (const name of ["undo", "redo"] as const) {
  const own = CodeMirror.commands[name];
  CodeMirror.commands[name] = (cm) => {
    const history = cm.cm6.state.facet(externalHistory);
    if (history) history[name]();
    else own(cm);
  };
}

const setVimInsert = StateEffect.define<boolean>();

const vimInsert = StateField.define<boolean>({
  // Vim starts in Normal mode.
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setVimInsert)) value = e.value;
    return value;
  },
});

interface ImeComposition {
  /** The span the composition occupies now: the replaced selection, mapped through its changes. */
  from: number;
  to: number;
  /** Selection contents replaced by the composition. */
  before: string;
  /** Selection before the composition, to restore it afterwards. */
  selection: { anchor: number; head: number };
  /** Whether the composition began in Visual mode (a selection in Normal mode is not Visual). */
  visual: boolean;
  /** Whether a dead key (`Dead`) triggered the composition. */
  dead: boolean;
  /** The text the IME committed. */
  ended: string | null;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Selection and text a composition is about to replace, before CodeMirror deletes it. */
interface ImeStart {
  from: number;
  to: number;
  before: string;
  selection: { anchor: number; head: number };
  visual: boolean;
  docLength: number;
  dead: boolean;
}

const imeCompositions = new WeakMap<EditorView, ImeComposition>();
const imeStarts = new WeakMap<EditorView, ImeStart>();
/** The last `Dead` keydown, to tell a dead-key composition from a Pinyin letter commit. */
const deadKeyAt = new WeakMap<EditorView, number>();
const DEAD_KEY_WINDOW_MS = 500;
/** The last Normal-mode composition's end, until a keydown reaches the editor (see `imeNextKey`). */
const imeEnded = new WeakMap<EditorView, { at: number; commit: string }>();
/** CodeMirror's own window is 100ms; the text input follows its dropped keydown a little later. */
const IME_NEXT_KEY_WINDOW_MS = 200;
/** Text input as the `KeyboardEvent.key` Vim maps (`<Space>`, `<CR>`, `<Tab>`). */
const TEXT_KEYS: Record<string, string> = { "\n": "Enter", "\t": "Tab" };
/** Views with a Normal-mode IME composition in progress (`imeCompositions` can't be iterated). */
const composingViews = new Set<EditorView>();

function endComposition(view: EditorView) {
  imeCompositions.delete(view);
  composingViews.delete(view);
}

/**
 * codemirror-vim only discards single-character IME commits in Normal mode, so
 * Chinese pinyin (often several characters) is written to the document. Let the
 * IME and CodeMirror own the composition normally, then drop its net change:
 * the preedit is temporary, an ASCII commit (dead keys) is replayed as a Vim
 * key, and text commits (CJK, words) are discarded. The changes are marked
 * transient, keeping them out of undo and the document model.
 */
function finishImeComposition(view: EditorView) {
  const composition = imeCompositions.get(view);
  if (!composition) return;
  endComposition(view);
  clearTimeout(composition.timer);
  const cm = getCM(view);
  if (!cm) return;
  const insert = !!cm.state.vim?.insertMode;
  const { from, to, before, selection, ended, dead } = composition;
  // The whole span, not the last change CodeMirror read: its changes are minimal diffs, so a
  // commit sharing a prefix or suffix with the preedit (`かんじを` → `漢字を`) touches only part of it.
  if (view.state.sliceDoc(from, to) !== before) {
    view.dispatch({
      changes: { from, to, insert: before },
      selection,
      annotations: [Transaction.addToHistory.of(false), transientChange.of(true)],
    });
  } else {
    const main = view.state.selection.main;
    if (main.anchor !== selection.anchor || main.head !== selection.head) {
      view.dispatch({ selection, annotations: transientChange.of(true) });
    }
  }
  // Dead keys and ASCII punctuation compositions are Vim commands (`^`, `` ` ``, `~`).
  // CJK commits are text, and so are single letters: Pinyin commits its raw letter when
  // the user switches to English with Shift, picks ABC or presses Enter, and replaying
  // `i` or `d` would enter Insert mode or arm an operator.
  if (!insert && ended?.length === 1 && ended.charCodeAt(0) < 0x80 && (dead || !/[A-Za-z]/.test(ended))) {
    Vim.handleKey(cm, ended, "user");
  }
}

const imeHandlers = EditorView.domEventHandlers({
  compositionstart(e, view) {
    if (typeof e.data !== "string") return false;
    const cm = getCM(view);
    if (!cm?.state.vim || cm.state.vim.insertMode) return false;
    // The capture listener normally flushed the previous composition already.
    if (imeCompositions.has(view)) finishImeComposition(view);
    const start = imeStarts.get(view);
    imeStarts.delete(view);
    const main = view.state.selection.main;
    // CodeMirror's own `compositionstart` observer deletes a multi-line selection
    // before this handler runs; keep the recorded selection and its text so it can
    // be restored after the composition, collapsed where the deletion happened.
    const deleted = !!start && view.state.doc.length !== start.docLength;
    composingViews.add(view);
    imeCompositions.set(view, {
      from: start ? (deleted ? main.from : start.from) : main.from,
      to: start ? (deleted ? main.from : start.to) : main.to,
      before: start ? start.before : view.state.sliceDoc(main.from, main.to),
      selection: start ? start.selection : { anchor: main.anchor, head: main.head },
      visual: start ? start.visual : !!cm.state.vim.visualMode,
      dead: start?.dead ?? false,
      ended: null,
      timer: undefined,
    });
    return false;
  },
  compositionupdate(_e, view) {
    if (!imeCompositions.has(view)) return false;
    const cm = getCM(view);
    if (cm?.state.vim && !cm.state.vim.insertMode && cm.state.vimPlugin) {
      // Keep codemirror-vim's single-character path from calling its
      // forceEndComposition() while we let the browser compose normally.
      cm.state.vimPlugin.useNextTextInput = false;
    }
    return false;
  },
  compositionend(e, view) {
    // CodeMirror sets `compositionPendingKey` here and clears it only when it sees
    // the next keydown within 100ms. We stop that keydown as an IME key, so clear the
    // flag now or a real Esc / `jk` typed after the commit is dropped on WebKit. Reset
    // codemirror-vim's flag too, which its keydown would otherwise have cleared.
    const inputState = (view as unknown as { inputState?: { compositionPendingKey?: boolean } }).inputState;
    if (inputState) inputState.compositionPendingKey = false;
    const cm = getCM(view);
    if (cm?.state.vimPlugin) cm.state.vimPlugin.useNextTextInput = false;
    const composition = imeCompositions.get(view);
    // Ignore the untrusted, data-less event codemirror-vim synthesises when it
    // force-ends a composition; real ends (even cancelled ones) are trusted.
    if (!composition || (typeof e.data !== "string" && !e.isTrusted)) return false;
    composition.ended = typeof e.data === "string" ? e.data : "";
    imeEnded.set(view, { at: Date.now(), commit: composition.ended });
    clearTimeout(composition.timer);
    composition.timer = setTimeout(() => finishImeComposition(view), 0);
    return false;
  },
});

/** The last keydown and whether it arrived outside Insert mode (see `vimKeyEcho`). */
const lastKeydown = new WeakMap<EditorView, { event: KeyboardEvent; at: number; normal: boolean }>();
const KEY_ECHO_WINDOW_MS = 100;

/** A keydown CodeMirror didn't drop reaches Vim the usual way (observers run before Vim's handler). */
const imeKeydown = EditorView.domEventObservers({
  keydown(e, view) {
    // A real key can arrive before the queued `compositionend` cleanup; restore the
    // document and selection first so Vim runs the key on the finished text.
    const composition = imeCompositions.get(view);
    if (composition && composition.ended !== null) finishImeComposition(view);
    imeEnded.delete(view);
    const vimState = getCM(view)?.state.vim;
    lastKeydown.set(view, { event: e, at: Date.now(), normal: !!vimState && !vimState.insertMode });
  },
});

/**
 * Text input echoing a key Vim already took outside Insert mode. Some macOS input methods
 * (Doubao in its English mode) still insert a key's character after its keydown was handled
 * and prevented, so `j` both moved and typed `j`, and `i` entered Insert mode and typed `i`.
 * Any later keydown replaces the record, so a key typed in the new Insert mode stays text.
 */
function vimKeyEcho(view: EditorView, text: string): boolean {
  const last = lastKeydown.get(view);
  if (!last || view.composing) return false;
  lastKeydown.delete(view);
  return (
    last.normal &&
    last.event.defaultPrevented &&
    last.event.key === (TEXT_KEYS[text] ?? text) &&
    Date.now() - last.at <= KEY_ECHO_WINDOW_MS
  );
}

/**
 * The key typed right after a Normal-mode composition when its keydown did not reach Vim
 * (CodeMirror's Safari composition guard can drop it, and some input methods type text with
 * no key event). Korean ends a composition implicitly, by the next key or an input source
 * switch, so `ㄱ` then a quick `j` hits this; Japanese and Chinese can too. Run a printable
 * key through Vim instead of writing it to the document; keys that type no text (Esc,
 * arrows) are still dropped.
 */
function imeNextKey(view: EditorView, text: string): boolean {
  const ended = imeEnded.get(view);
  if (!ended || view.composing) return false;
  if (Date.now() - ended.at > IME_NEXT_KEY_WINDOW_MS) {
    imeEnded.delete(view);
    return false;
  }
  const composition = imeCompositions.get(view);
  if (composition?.ended === null) return false;
  // The IME's own commit (or the part CodeMirror reports of it) belongs to the composition.
  if (ended.commit.endsWith(text)) return false;
  if (text.length !== 1 || text.charCodeAt(0) >= 0x80) return false;
  const cm = getCM(view);
  const vimState = cm?.state.vim;
  if (!cm || !vimState || vimState.insertMode || cm.curOp?.isVimOp) return false;
  imeEnded.delete(view);
  if (composition) finishImeComposition(view);
  // Through `vimKeyFromEvent` like a keydown, for `<Space>`/`<CR>` and 'langmap'.
  const key = Vim.vimKeyFromEvent({ key: TEXT_KEYS[text] ?? text } as KeyboardEvent, vimState);
  if (key) Vim.handleKey(cm, key, "user");
  return true;
}

/** Let CodeMirror apply the composing text; it is removed when the IME ends. */
const imeInput = EditorView.inputHandler.of((view, _from, _to, text) => {
  if (imeNextKey(view, text) || vimKeyEcho(view, text)) return true;
  const composition = imeCompositions.get(view);
  const cm = getCM(view);
  const vim = cm?.state.vim;
  if (composition) {
    // Between `compositionend` and the cleanup timer the composition has ended; the
    // commit or direct text right after it must not be applied on top of it.
    if (composition.ended !== null) {
      finishImeComposition(view);
      return true;
    }
    // Some macOS input methods commit a candidate with an `insertReplacementText` input
    // and `isComposing: false`, without a `compositionend`; CodeMirror ends its composing
    // state on that `beforeinput` (`view.composing` is false). It is a commit, not a
    // composition update: restore the text and selection from before the composition.
    if (!view.composing) {
      composition.ended = text;
      imeEnded.set(view, { at: Date.now(), commit: text });
      finishImeComposition(view);
      return true;
    }
    if (vim && !vim.insertMode && cm?.state.vimPlugin) cm.state.vimPlugin.useNextTextInput = false;
    return false;
  }
  if (!cm || !vim || vim.insertMode || cm.curOp?.isVimOp) return false;
  // Text input reaching a Normal or Visual editor outside a composition came from an
  // input method: macOS Pinyin and Sogou send digits, spaces and symbols as plain
  // `insertText` with no `compositionstart`, and the keydown that follows has keyCode
  // 229. It must never be written to the document. The commit of a composition that
  // just finished is dropped; a single ASCII key acts as the Vim command it stands for.
  const ended = imeEnded.get(view);
  if (ended?.commit.endsWith(text)) return true;
  if (text.length === 1 && text.charCodeAt(0) < 0x80) {
    const key = Vim.vimKeyFromEvent({ key: TEXT_KEYS[text] ?? text } as KeyboardEvent, vim);
    if (key) Vim.handleKey(cm, key, "user");
  }
  return true;
});

/** Keeps the composition's span current, including commits CodeMirror reports after
 * `compositionend`: composing text at its edges belongs to it, other edits there don't. */
const imeTracker = ViewPlugin.define((view) => ({
  update(update) {
    const composition = imeCompositions.get(view);
    if (!composition) return;
    for (const tr of update.transactions) {
      if (!tr.docChanged) continue;
      const compose = tr.isUserEvent("input.type.compose") || !!tr.annotation(transientChange);
      composition.from = tr.changes.mapPos(composition.from, compose ? -1 : 1);
      composition.to = Math.max(composition.from, tr.changes.mapPos(composition.to, compose ? 1 : -1));
    }
  },
}));

/**
 * Composition changes are temporary: no undo entry, no document/backend sync. Only those of a
 * composition the IME started: codemirror-vim labels its own edits (`x`, `dd`, `ciw`…)
 * `input.type.compose` too, to group them for undo, and those are real edits. CodeMirror also
 * deletes a multi-line selection with a plain `input` event when a composition starts, before
 * the composition's handler records it; keep that deletion temporary too.
 */
const imeTransactions = EditorState.transactionExtender.of((tr) => {
  if (!composingState(tr.startState)) return null;
  // Every input transaction while a Normal/Visual composition is tracked belongs to it.
  // CodeMirror can drop its own composing flag before the composition ends (WebKit skips
  // `compositionend` on some commits, and CodeMirror synthesizes one), which labels the
  // next composition update `input.type` instead of `input.type.compose`.
  const temporary = tr.isUserEvent("input.type") || tr.annotation(Transaction.userEvent) === "input";
  return temporary ? { annotations: [Transaction.addToHistory.of(false), transientChange.of(true)] } : null;
});

/** Whether `state` is the current state of a view with an IME composition in progress. */
function composingState(state: EditorState): boolean {
  for (const view of composingViews) if (view.state === state) return true;
  return false;
}

const imeCleanup = ViewPlugin.define((view) => ({
  destroy() {
    const composition = imeCompositions.get(view);
    if (composition) {
      clearTimeout(composition.timer);
      endComposition(view);
    }
    imeStarts.delete(view);
    composingViews.delete(view);
    deadKeyAt.delete(view);
  },
}));

/**
 * IME keys in Insert and Normal mode belong to the input method alone: Vim mappings (including
 * insert-mode mappings such as `inoremap jk <Esc>`), the editor keymaps, popups and completion
 * must not act on them, and the key must keep its native default action. Intercept in the capture
 * phase on the editor root, before CodeMirror dispatches the event to its DOM handlers, without
 * preventing the default. An active composition that began in Visual mode is still left to Vim;
 * the commit key it sends after `compositionend` is still the input method's alone.
 */
const EDITABLE_SELECTOR = "input, textarea, select, button, [contenteditable]";

const imeKeyBoundary = ViewPlugin.define((view) => {
  const onKeyDown = (e: KeyboardEvent) => {
    if (!(e.target instanceof Node) || !view.contentDOM.contains(e.target)) return;
    // A dead key's composition commit is a Vim command (`^`, `` ` ``); remember it even
    // though the keydown itself belongs to the input method.
    if (e.key === "Dead") deadKeyAt.set(view, Date.now());
    else if (!isImeKey(e)) deadKeyAt.delete(view);
    if (!isImeKey(e)) return;
    const vim = getCM(view)?.state.vim;
    if (!vim) return;
    // A Normal-mode composition selects its preedit text, which makes codemirror-vim enter
    // Visual mode for the duration of the composition; only a composition that began in
    // Visual mode is left to Vim, and only while it is still composing.
    const composition = imeCompositions.get(view);
    if (vim.visualMode && composition?.visual && composition.ended === null && e.isComposing) return;
    const control = e.target instanceof Element ? e.target.closest(EDITABLE_SELECTOR) : null;
    if (control && control !== view.contentDOM) return;
    e.stopPropagation();
  };
  view.dom.addEventListener("keydown", onKeyDown, true);
  return {
    destroy() {
      view.dom.removeEventListener("keydown", onKeyDown, true);
    },
  };
});

/**
 * Records what a Normal or Visual composition replaces before CodeMirror's own
 * `compositionstart` observer runs: it deletes a multi-line selection immediately, which
 * would otherwise be lost for good. Runs in the capture phase on the editor root.
 */
const imeCompositionStart = ViewPlugin.define((view) => {
  const onCompositionStart = (e: CompositionEvent) => {
    if (typeof e.data !== "string") return;
    if (!(e.target instanceof Node) || !view.contentDOM.contains(e.target)) return;
    const control = e.target instanceof Element ? e.target.closest(EDITABLE_SELECTOR) : null;
    if (control && control !== view.contentDOM) return;
    const cm = getCM(view);
    if (!cm?.state.vim || cm.state.vim.insertMode) return;
    // A composition can begin before the previous commit's cleanup timer ran; finish it
    // now so its preedit does not leak into this one.
    if (imeCompositions.has(view)) finishImeComposition(view);
    const range = view.state.selection.main;
    const deadAt = deadKeyAt.get(view);
    deadKeyAt.delete(view);
    const start: ImeStart = {
      from: range.from,
      to: range.to,
      before: view.state.sliceDoc(range.from, range.to),
      selection: { anchor: range.anchor, head: range.head },
      visual: !!cm.state.vim.visualMode,
      docLength: view.state.doc.length,
      dead: deadAt !== undefined && Date.now() - deadAt <= DEAD_KEY_WINDOW_MS,
    };
    imeStarts.set(view, start);
    composingViews.add(view);
  };
  view.dom.addEventListener("compositionstart", onCompositionStart, true);
  return {
    destroy() {
      view.dom.removeEventListener("compositionstart", onCompositionStart, true);
    },
  };
});

/**
 * IdeaVim's Escape: an open popup, lookup, find bar or template closes first
 * (the editor's Escape key bindings). In Insert mode one Escape also leaves
 * Insert mode. In Visual mode Escape always leaves Visual mode.
 */
const escapeClosesPopupsFirst = EditorView.domEventHandlers({
  keydown(e, view) {
    if (isImeKey(e)) return false;
    if (e.key !== "Escape" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    const vim = getCM(view)?.state.vim;
    if (vim?.visualMode) return false;
    const handled = runScopeHandlers(view, e, "editor");
    // In Insert mode Vim gets this Escape even after a popup closes.
    if (vim?.insertMode) return false;
    return handled;
  },
});

/**
 * Keys the user gave to the IDE in the conflicts table never reach Vim. An IDE action bound
 * to one has already run (the keyboard dispatcher, before the editor); otherwise the editor's
 * own key bindings run (Select All), else the browser default (cut, paste).
 */
const ideHandledKeys = EditorView.domEventHandlers({
  keydown(e, view) {
    if (isImeKey(e)) return false;
    const stroke = strokeOf(e);
    if (!stroke) return false;
    const settings = useVimSettings.getState();
    const mode = vimModeOf(e.target);
    const ideOverride = movedToIde(stroke, settings.handlers);
    const action = modeMovedToIde(stroke, settings.handlers, mode)
      ? modeAction(stroke, mode)
      : ideOverride && mode === "visual"
        ? ideActionFor(stroke, mode)
        : null;
    const visualPaste = action === "edit.paste" && mode === "visual";
    if (action && (!visualPaste || view.state.selection.ranges.some((range) => !range.empty))) {
      // Before the editor keymap: its default Ctrl-v scrolls the page, not pastes.
      e.preventDefault();
      void executeAction(action);
      // Paste reads the clipboard asynchronously. Vim leaves Visual mode when the paste
      // replaces the selection and sets the caret, so only copy needs an explicit exit.
      if (action === "edit.copy") {
        const cm = getCM(view);
        if (cm?.state.vim?.visualMode) Vim.exitVisualMode(cm as never);
      }
      return true;
    }
    if (!ideOverride) return false;
    if (runScopeHandlers(view, e, "editor")) return true;
    // Returning true would cancel the browser's cut or paste: skip Vim's handler for this event only.
    const plugin = getCM(view)?.state.vimPlugin as { handleKey?: unknown } | undefined;
    if (plugin) {
      plugin.handleKey = () => undefined;
      queueMicrotask(() => delete plugin.handleKey);
    }
    return false;
  },
});

const LINE_MOTIONS: Record<string, 1 | -1> = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 };

/** Normal-mode `j`/`k` on the last/first line continue into the host's neighbouring editor (notebook cells). */
/**
 * Insert mode's Ctrl+N / Ctrl+P (Vim's next / previous match) move through an open completion
 * lookup, as ↓ / ↑ do. With no lookup open they keep their Vim meaning.
 */
const lookupKeysInInsert = EditorView.domEventHandlers({
  keydown(e, view) {
    if (isImeKey(e)) return false;
    if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || (e.code !== "KeyN" && e.code !== "KeyP")) return false;
    if (!getCM(view)?.state.vim?.insertMode || !moveLookup(view, e.code === "KeyN")) return false;
    e.preventDefault();
    return true;
  },
});

const lineMotionLeavesEditor = EditorView.domEventHandlers({
  keydown(e, view) {
    const direction = LINE_MOTIONS[e.key];
    const leave = view.state.facet(adjacentEditor);
    if (!direction || !leave || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    const vimState = getCM(view)?.state.vim;
    if (!vimState || vimState.insertMode || vimState.visualMode) return false;
    // A count, operator or register applies to this editor only (`3j`, `dj`).
    const input = vimState.inputState;
    if (input.operator || input.keyBuffer.length || input.prefixRepeat.length || input.motionRepeat.length)
      return false;
    if (input.registerName) return false;
    const { doc, selection } = view.state;
    const line = doc.lineAt(selection.main.head);
    if (direction > 0 ? line.number < doc.lines : line.number > 1) return false;
    if (!leave(direction, selection.main.head - line.from)) return false;
    e.preventDefault();
    return true;
  },
});

const modeTracker = (ctx?: EditorDocContext) =>
  ViewPlugin.define((view) => {
    const cm = getCM(view);
    let state: VimModeState = { mode: cm?.state.vim?.insertMode ? "insert" : "normal", sub: null };
    // Claims read this attribute synchronously; it must be current even while another editor has focus.
    view.dom.setAttribute(VIM_MODE_ATTR, state.mode);
    const publish = () => {
      useVimMode.setState(state);
      setContext("vim.mode", state.mode);
      if (ctx) reportInputMode(ctx.path, state.mode, state.sub);
    };
    // Not `view.hasFocus`: that also needs the window focused, and this editor stays the last focused one.
    const focused = () => view.root.activeElement === view.contentDOM;
    const onModeChange = (e: { mode: string; subMode?: string }) => {
      state = { mode: e.mode, sub: e.subMode === "linewise" || e.subMode === "blockwise" ? e.subMode : null };
      view.dom.setAttribute(VIM_MODE_ATTR, state.mode);
      queueMicrotask(() => view.dispatch({ effects: setVimInsert.of(e.mode === "insert" || e.mode === "replace") }));
      if (focused()) publish();
    };
    cm?.on("vim-mode-change", onModeChange);
    view.contentDOM.addEventListener("focus", publish);
    if (focused()) publish();
    return {
      destroy() {
        cm?.off("vim-mode-change", onModeChange);
        view.contentDOM.removeEventListener("focus", publish);
      },
    };
  });

/**
 * WebKitGTK keeps the cursor layer's unfocused style painted after a focus class change: the
 * focused block cursor then blinks between solid and hidden. Recreate the block cursor element
 * whenever focus changes, so the new element only ever has the current focus style.
 */
function resetVimBlockCursor(view: EditorView) {
  const plugin = getCM(view)?.state.vimPlugin as
    | { blockCursor?: { drawSel(value: { cursors: [] }): void; scheduleRedraw(): void } }
    | undefined;
  if (!plugin?.blockCursor) return;
  plugin.blockCursor.drawSel({ cursors: [] });
  plugin.blockCursor.scheduleRedraw();
}

/**
 * WebKit can report a window focus change without firing focus/blur on the editor element, leaving
 * CodeMirror's `.cm-focused` class and block cursor stale after Alt+Tab back. Refresh both.
 */
const windowFocusSync = ViewPlugin.define((view) => {
  const win = view.dom.ownerDocument.defaultView;
  if (!win) return {};
  const sync = () => {
    queueMicrotask(() => {
      if (view.hasFocus !== view.dom.classList.contains("cm-focused")) view.update([]);
      resetVimBlockCursor(view);
    });
  };
  win.addEventListener("focus", sync);
  win.addEventListener("blur", sync);
  return {
    update(update) {
      if (update.focusChanged) resetVimBlockCursor(view);
    },
    destroy() {
      win.removeEventListener("focus", sync);
      win.removeEventListener("blur", sync);
    },
  };
});

const caret = "var(--caret, var(--fg-strong))";

/** Block caret and command line in theme tokens (the package's defaults are fixed colours). */
const vimTheme = EditorView.theme({
  // A solid block with the character under it in the editor's background colour, as IdeaVim's
  // block caret: a translucent fill over light text on a dark theme read as a brighter letter.
  "&.cm-focused > .cm-scroller > .cm-vimCursorLayer .cm-fat-cursor": {
    background: caret,
    outline: "none",
  },
  // The package sets the letter's own colour inline; a partial block (replace, operator-pending)
  // draws no letter.
  "&.cm-focused > .cm-scroller > .cm-vimCursorLayer .cm-fat-cursor:not([style*='color: transparent'])": {
    color: "var(--bg-editor, var(--bg-island, var(--bg-app))) !important",
  },
  // An unfocused editor shows no caret, as CodeMirror hides its native one; the package's hollow
  // outline would otherwise stay visible at the last position when focus moves to a tool window.
  "&:not(.cm-focused) > .cm-scroller > .cm-vimCursorLayer .cm-fat-cursor": {
    display: "none",
  },
  ".cm-vim-panel": {
    padding: "2px 10px",
    minHeight: "1.6em",
    alignItems: "center",
    // The command line is text like the code above it: same configured font and zoom.
    fontFamily: "var(--openidea-editor-font, var(--font-mono))",
    fontSize: "var(--openidea-editor-font-size, var(--fs-code))",
    background: "var(--bg-elev)",
    color: "var(--fg)",
    borderTop: "1px solid var(--border)",
  },
  // The package writes `font-family: monospace` inline on the span that holds the prefix
  // and the input; only an important rule beats an inline declaration, and `inherit` then
  // picks up the panel's font.
  ".cm-vim-panel span": { fontFamily: "inherit !important" },
  ".cm-vim-panel input": { color: "var(--fg)", fontFamily: "inherit", fontSize: "inherit" },
});

/** Vim for one editor. Highest precedence: Vim sees keys before the editor's keymaps. */
export function vimExtension(ctx?: EditorDocContext): Extension {
  defineExCommands();
  installClipboardHooks();
  return [
    Prec.highest([
      vimInsert,
      imeKeyBoundary,
      imeCompositionStart,
      imeHandlers,
      imeKeydown,
      imeInput,
      imeTracker,
      imeTransactions,
      escapeClosesPopupsFirst,
      lineMotionLeavesEditor,
      lookupKeysInInsert,
      ideHandledKeys,
      vim(),
      modeTracker(ctx),
      vimJumpHistory(later),
      windowFocusSync,
    ]),
    pendingInsertUndoBreak,
    insertUndoBreakExtender,
    imeCleanup,
    vimTheme,
    EditorView.editorAttributes.of({ [VIM_EDITOR_ATTR]: "true" }),
  ];
}

function later(run: () => void) {
  // Ex commands run inside Vim's key handling; closing the editor there would destroy it mid-call.
  setTimeout(run, 0);
}

/** `:action <id>`: an IdeaVim action id or an OpenIDEA one. Returns the action run, or null. */
export function runIdeAction(id: string | undefined): string | null {
  if (!id) {
    showStatusInfo("Usage: :action <action id>");
    return null;
  }
  const resolved = resolveActionId(id);
  if (!getAction(resolved)) {
    showStatusInfo(`Vim: no action "${id}"`);
    return null;
  }
  later(() => void executeAction(resolved));
  return resolved;
}

/** Set by `<C-g>u`: the next transaction closes the current history event. */
const insertUndoBreak = StateEffect.define<null>();

const pendingInsertUndoBreak = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    if (tr.effects.some((e) => e.is(insertUndoBreak))) value = true;
    // The extender below marks the next transaction; clear the flag with it.
    if (value && tr.annotation(isolateHistory)) value = false;
    return value;
  },
});

/**
 * codemirror-vim ends an Insert-mode mapping with a selection transaction of
 * its own. A cursor update right after `<C-g>u` must be isolated on both sides
 * so the following text starts a new group; a text change is isolated before
 * it, so it starts that group itself and later typing joins it.
 */
const insertUndoBreakExtender = EditorState.transactionExtender.of((tr) => {
  if (!tr.startState.field(pendingInsertUndoBreak, false)) return null;
  return { annotations: isolateHistory.of(tr.docChanged ? "before" : "full") };
});

/**
 * Vim's insert-mode `<C-g>u` breaks the undo sequence. codemirror-vim has no
 * such command and types unknown `<...>` keys literally while running a
 * mapping, so `inoremap . .<C-g>u` wrote ".<C-g>u" into the document. The
 * engine patch binds `<C-g>u` to this action, which requests the break.
 */
const INSERT_UNDO_BREAK = "openideaUndoBreak";

Vim.defineAction(INSERT_UNDO_BREAK, (cm) => {
  cm.cm6.dispatch({ effects: insertUndoBreak.of(null) });
});

let exDefined = false;

/** OpenIDEA's Ex commands: `:w`, `:wa`, `:q`, `:qa`, `:wq`, `:x`, `:split`, `:vsplit`, `:only`, `:close`, `:wincmd`, `:action`, `:actionlist`. */
export function defineExCommands() {
  if (exDefined) return;
  exDefined = true;
  const run = (id: string) => () => later(() => void executeAction(id));
  const saveThenClose = () =>
    later(() => {
      void executeAction("file.save").then(() => executeAction("editor.closeTab"));
    });
  Vim.defineEx("write", "w", run("file.save"));
  Vim.defineEx("wall", "wa", run("file.save"));
  Vim.defineEx("quit", "q", run("editor.closeTab"));
  Vim.defineEx("qall", "qa", run("editor.closeAllTabs"));
  Vim.defineEx("wq", "wq", saveThenClose);
  Vim.defineEx("xit", "x", saveThenClose);
  Vim.defineEx("split", "sp", run("editor.splitDown"));
  Vim.defineEx("vsplit", "vs", run("editor.splitRight"));
  Vim.defineEx("only", "on", run("editor.unsplitAll"));
  Vim.defineEx("close", "clo", run("editor.unsplit"));
  Vim.defineEx("wincmd", "winc", (_cm, params) => {
    const parsed = parseWincmd(params.argString, params.line);
    if (parsed) runWindowCommand(parsed.cmd, parsed.repeat, later);
  });
  Vim.defineEx("action", "action", (_cm, params) => void runIdeAction(params.args?.[0]));
  Vim.defineEx("actionlist", "actionl", (_cm, params) =>
    later(() => showVimActionList(params.argString?.trim() ?? "")),
  );
  defineFunctionTextObjects();
  defineWindowCommands(later);
  installWindowKeymaps();
}

/**
 * The first key of a mapping's lhs — `<Space>` / `,` / `x` and so on. Vim's own
 * single-key built-ins occupy most of these: codemirror-vim prefers a full
 * match over a partial one, so `<Space>` → `l` or `,` → repeat-find would fire
 * before a `<leader>…` sequence can complete (#2337). The fix is to unmap the
 * built-in while a user mapping starts with that key.
 *
 * codemirror-vim tells defaults from user mappings by count (`mapclear` and
 * `noremap` treat the last N entries as defaults), so the default keymap must
 * keep its size: the first time a key is shadowed, its built-in is swapped for a
 * stand-in entry right after `mapclear`, before any user mapping, where it
 * becomes part of the default region. Later applies only switch the stand-in's
 * `keys` between the built-in key and one nothing can type.
 */
const LEADER_BUILTIN_DEFAULTS: Record<string, Record<string, unknown>> = {
  "<Space>": { keys: "<Space>", type: "keyToKey", toKeys: "l" },
  "<S-Space>": { keys: "<S-Space>", type: "keyToKey", toKeys: "w" },
  "<C-Space>": { keys: "<C-Space>", type: "keyToKey", toKeys: "W" },
  "<BS>": { keys: "<BS>", type: "keyToKey", toKeys: "h" },
  "<S-BS>": { keys: "<S-BS>", type: "keyToKey", toKeys: "b" },
  "<C-BS>": { keys: "<C-BS>", type: "keyToKey", toKeys: "B" },
  "<Del>": { keys: "<Del>", type: "keyToKey", toKeys: "x" },
  ",": { keys: ",", type: "motion", motion: "repeatLastCharacterSearch", motionArgs: { forward: false } },
  ";": { keys: ";", type: "motion", motion: "repeatLastCharacterSearch", motionArgs: { forward: true } },
};

/** Stand-ins for the built-ins a leader has shadowed, by key. */
const leaderStandIns = new Map<string, { keys: string }>();
/** Keys of a shadowed stand-in: no key sequence starts with NUL. */
const SHADOWED = "\u0000";

function shadowLeaderBuiltins(commands: readonly RcCommand[]) {
  const shadow = new Set<string>();
  for (const c of commands) {
    // Only the single-key motions a leader reuses: shadowing an operator or prefix
    // (`d`, `c`, `y`, `<C-d>`…) would break every command built on it.
    if ((c.kind === "map" || c.kind === "mapEx") && firstKey(c.lhs) in LEADER_BUILTIN_DEFAULTS) {
      shadow.add(firstKey(c.lhs));
    }
  }
  for (const [key, standIn] of leaderStandIns) standIn.keys = shadow.has(key) ? SHADOWED : key;
  for (const key of shadow) {
    // The builtins this shadows are context-less; `undefined` matches them.
    if (leaderStandIns.has(key) || !Vim.unmap(key, undefined as unknown as string)) continue;
    const standIn = { ...LEADER_BUILTIN_DEFAULTS[key], keys: SHADOWED };
    Vim._mapCommand(standIn as never);
    leaderStandIns.set(key, standIn);
  }
}

function firstKey(lhs: string): string {
  return /^<[^<>]+>|^./.exec(lhs)?.[0] ?? lhs;
}

/**
 * The value `set name{op}value` gives an option, as in Vim: numbers add, subtract or multiply;
 * comma lists append an item once (`+=`), remove it (`-=`) or put it first (`^=`).
 */
function adjustedOption(name: string, op: SetOp, value: string): string | number {
  const current = Vim.getOption(name);
  // A number option (rc values arrive as text, so `set x=100` stores "100").
  if (typeof current === "number" || (typeof current === "string" && /^-?\d+$/.test(current))) {
    if (!/^-?\d+$/.test(value)) throw new Error(`number required: ${value}`);
    const [a, b] = [Number(current), Number(value)];
    return op === "+=" ? a + b : op === "-=" ? a - b : a * b;
  }
  const items = (typeof current === "string" ? current : "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const rest = items.filter((v) => v !== value);
  if (op === "-=") return rest.join(",");
  if (op === "^=") return (items.includes(value) ? items : [value, ...items]).join(",");
  return (items.includes(value) ? items : [...items, value]).join(",");
}

/** Values the options had before the rc file set them: a line removed from the file ends its effect on reload. */
const beforeRc = new Map<string, unknown>();

/** Applies rc commands (replacing earlier rc mappings and options). Returns problems to report. */
export function applyRcCommands(commands: readonly RcCommand[]): string[] {
  defineExCommands();
  Vim.mapclear();
  // Backwards: an option can be recorded again under its alias after it was set.
  for (const [name, value] of [...beforeRc].reverse()) Vim.setOption(name, value as string);
  beforeRc.clear();
  resetLineNumberOptions();
  shadowLeaderBuiltins(commands);
  installWindowKeymaps();
  const problems: string[] = [];
  for (const c of commands) {
    try {
      if (c.kind === "set") {
        const before = Vim.getOption(c.name) as unknown;
        if (!beforeRc.has(c.name) && before !== undefined && !(before instanceof Error)) beforeRc.set(c.name, before);
        const err = Vim.setOption(c.name, c.op ? adjustedOption(c.name, c.op, String(c.value)) : c.value);
        if (err) problems.push(`set ${c.name}: ${err.message}`);
      } else if (c.kind === "map") {
        const winCmd = c.noremap ? windowCommandOfRhs(c.rhs) : null;
        if (winCmd) mapNoremapWindowCommand(c.lhs, winCmd, c.mode);
        else if (c.noremap) Vim.noremap(c.lhs, c.rhs, c.mode as string);
        else Vim.map(c.lhs, c.rhs, c.mode as string);
      } else {
        Vim._mapCommand({ keys: c.lhs, type: "keyToEx", exArgs: { input: c.ex }, context: c.mode } as never);
      }
    } catch (e) {
      problems.push(`${c.kind === "set" ? c.name : c.lhs}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return problems;
}

/** Test hook: runs an Ex command line in `view`. */
export function _handleEx(view: EditorView, input: string) {
  const cm = getCM(view);
  if (cm) Vim.handleEx(cm as never, input);
}
