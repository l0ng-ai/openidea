/**
 * Delivers the IME commits xterm loses, and leaves everything else to xterm.
 *
 * `CoreBrowserTerminal._inputEvent` ignores an `insertText` event when it is `composed` and
 * a keydown is still pending (`_keyDownSeen`). That is right for keys xterm already sent
 * from keydown or keypress (plain typing, Option/AltGr characters), but IMEs that commit
 * without composition events (Doubao on macOS) inject their text asynchronously while the
 * keydown that started the commit is still waiting for its keyup, so the commit is dropped.
 * `CompositionHelper` has the same problem from the other side: it reads a keyCode-229
 * commit from a `setTimeout(0)` snapshot diff of the textarea, which misses text inserted
 * after that timer. (xterm 6.1 guards that diff with a single timer and no longer sends DEL
 * when an IME clears the textarea first; text inserted later is still missed.)
 *
 * So only the commits xterm would lose are taken over:
 * - a keyCode-229 keydown never reaches xterm, so its deferred textarea diff cannot run;
 * - while such a keydown is pending, an `insertText` is sent from the event's own `data`
 *   (not from a value diff), then the textarea is cleared;
 * - composition input that arrives without a `compositionstart` is sent the same way;
 * - so is an `insertText` while only a modifier is down: an IME that commits a shifted
 *   character directly (`？` from Shift+/ with WeChat or Pinyin) delivers it before the
 *   character's keydown, and the Shift keydown armed xterm's gate, so the first press was
 *   dropped. xterm 6.1 stops arming that gate for a modifier keydown, but the textarea is
 *   ours for as long as an IME key is pending on every version, so the commit is taken over
 *   either way — and still sent exactly once;
 * - macOS Korean 2-Set updates one syllable with `insertReplacementText` and no composition
 *   events: each replacement erases what the previous update sent and writes the new syllable.
 *   The IME finds the syllable by its range in the textarea, so Hangul stays there (xterm
 *   empties the textarea on Enter).
 *
 * Everything else stays xterm's: real compositions (`compositionstart` … `compositionend`),
 * input events for keys xterm already sent, and input with no IME keydown behind it.
 *
 * A real composition still needs three corrections before xterm sends it:
 * - Cmd pressed during it looks to xterm like a key that ends the composition: it sends the text
 *   composed so far, unconverted letters included, and the whole text again on `compositionend`;
 * - switching the input source mid-composition (CapsLock with macOS Pinyin) reports a
 *   keyCode-0 keydown before `compositionend`; xterm takes it for a key that ends the
 *   composition and sends the text at once, then sends it again on `compositionend`;
 * - the letters committed by that switch keep the separators the IME showed between syllables
 *   (`awd` arrives as `aw d`, `nihao` as `ni'hao`), so the textarea is rewritten to what was typed.
 */
import { isImeKey, isQuoteKey, typedImeCommit } from "@/platform/ime";

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

/** Commit-shaped input events that xterm's own input path ignores entirely. */
const COMPOSITION_COMMITS = new Set(["insertFromComposition", "insertCompositionText"]);

/** Hangul letters and syllables. */
const HANGUL = /^[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]+$/;

export interface TerminalInputOptions {
  /** The xterm host; capturing here keeps xterm's textarea listeners out of our commits. */
  host: HTMLElement;
  textarea: HTMLTextAreaElement;
  send: (data: string) => void;
}

/**
 * Takes input-method commits away from xterm's textarea handling. Returns a disposer.
 *
 * `send` receives the committed text once per commit, in order; it is never called for
 * input a real composition produced (xterm sends that), nor for input xterm handles itself.
 */
export function ownTerminalInput({ host, textarea, send }: TerminalInputOptions): () => void {
  let composing = false;
  /** The composition text the IME displays, from the last `compositionupdate`. */
  let composition = "";
  /** A key went down during the composition; dictation composes without any. */
  let keyTyped = false;
  /** A `'` key went down during the composition: its `'` was typed, not inserted by the IME. */
  let quoteTyped = false;
  /** The pending keydown went to the input method, so its keypress belongs to it too. */
  let imeKey = false;
  /** The pending key belongs to an IME: its commit is ours to deliver. */
  let imeDown = false;
  /** Since the last keyup: a modifier went down, and any other key went down. */
  let modifierDown = false;
  let keyDown = false;
  /** xterm got a keypress whose input event is still to come. */
  let pressed = false;
  /** The text the last event delivered, which an inline replacement replaces. */
  let replaceable = "";

  const onKeyDown = (e: KeyboardEvent) => {
    if (composing) {
      // Cmd types nothing; its composition goes on.
      if (e.key === "Meta") return e.stopPropagation();
      if (!MODIFIERS.has(e.key)) keyTyped = true;
      if (isQuoteKey(e)) quoteTyped = true;
      // The input-source switch, not a key: the commit follows on `compositionend`.
      if (e.keyCode === 0) e.stopPropagation();
      return;
    }
    if (MODIFIERS.has(e.key)) modifierDown = true;
    else keyDown = true;
    imeKey = isImeKey(e);
    imeDown = imeKey;
    if (!imeKey && !MODIFIERS.has(e.key)) replaceable = "";
    if (imeKey) {
      // The IME owns this key: xterm must not run its deferred textarea diff or send the
      // keypress, and the text it commits next is ours.
      e.stopPropagation();
    }
  };

  // xterm emits a pressed character from keypress; for an IME key that would duplicate the
  // text the input event delivers.
  const onKeyPress = (e: KeyboardEvent) => {
    // Telex tools on macOS post a retyped `ông` as one key event. xterm builds its keypress
    // text from `charCode`, which holds only `ô`, so the input event must deliver this one.
    if (!composing && e.key.length > 1 && e.key !== "Enter") imeKey = imeDown = true;
    if (imeKey) e.stopPropagation();
    else pressed = true;
  };

  const onKeyUp = () => {
    imeKey = false;
    imeDown = false;
    modifierDown = false;
    keyDown = false;
  };

  const onInput = (e: InputEvent) => {
    if (composing || !e.data) return;
    if (e.inputType === "insertReplacementText") {
      // One character only: a longer replacement (autocorrect) covers text sent earlier too.
      if ([...e.data].length !== 1 || [...replaceable].length !== 1) return;
      e.stopPropagation();
      if (replaceable !== e.data) send(`\x7f${e.data}`);
      replaceable = e.data;
      return;
    }
    if (e.inputType === "insertText") {
      const typed = pressed;
      pressed = false;
      // Without an IME keydown behind it this is xterm's: it drops the event for a key it
      // already sent (Option/AltGr, plain typing) and delivers the rest (dictation, emoji).
      // With only a modifier down, no key of xterm's is behind it: xterm would drop it too.
      // The first letter of a macOS Korean syllable comes before its keydown: xterm would drop
      // it while the previous key is still held.
      if (!imeDown && !(modifierDown && !keyDown) && (typed || !HANGUL.test(e.data))) {
        replaceable = e.data;
        return;
      }
    } else if (!COMPOSITION_COMMITS.has(e.inputType)) {
      return;
    }
    e.stopPropagation();
    send(e.data);
    replaceable = e.data;
    if (!HANGUL.test(e.data)) textarea.value = "";
  };

  const onCompositionStart = () => {
    composing = true;
    composition = "";
    keyTyped = false;
    quoteTyped = false;
    replaceable = "";
  };
  const onCompositionUpdate = (e: CompositionEvent) => {
    composition = e.data;
  };
  // Runs before xterm reads the commit from the textarea, which it defers by a task.
  const onCompositionEnd = (e: CompositionEvent) => {
    composing = false;
    replaceable = "";
    const commit = typedImeCommit(e.data, composition, { keyTyped, quoteTyped });
    keyTyped = false;
    quoteTyped = false;
    if (commit !== e.data && textarea.value.endsWith(e.data)) {
      textarea.value = textarea.value.slice(0, -e.data.length) + commit;
    }
  };

  host.addEventListener("keydown", onKeyDown, true);
  host.addEventListener("keypress", onKeyPress, true);
  host.addEventListener("input", onInput, true);
  host.addEventListener("keyup", onKeyUp, true);
  textarea.addEventListener("compositionstart", onCompositionStart);
  textarea.addEventListener("compositionupdate", onCompositionUpdate);
  textarea.addEventListener("compositionend", onCompositionEnd);
  return () => {
    host.removeEventListener("keydown", onKeyDown, true);
    host.removeEventListener("keypress", onKeyPress, true);
    host.removeEventListener("input", onInput, true);
    host.removeEventListener("keyup", onKeyUp, true);
    textarea.removeEventListener("compositionstart", onCompositionStart);
    textarea.removeEventListener("compositionupdate", onCompositionUpdate);
    textarea.removeEventListener("compositionend", onCompositionEnd);
  };
}
