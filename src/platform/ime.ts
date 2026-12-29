/** A text field can own the on-screen keyboard from inside a shadow root. */
export function hasFocusedTextField(doc: Document): boolean {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return !!active?.matches("input, textarea, [contenteditable=true]");
}

/**
 * True while an input method is composing, including the key that ends it: WebKit sends the
 * Enter / Space that commits a candidate after `compositionend`, with `isComposing` already
 * false and keyCode 229, so a handler checking `isComposing` alone runs that Enter.
 */
export function isImeKey(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

function isPlainTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return false;
  // xterm's hidden textarea has its own IME handling (features/terminal/imeInput.ts).
  return !target.closest(".xterm");
}

/**
 * Keeps IME keys away from every handler of an `<input>` / `<textarea>`. Each handler that
 * reacts to Enter, arrows or Escape must otherwise guard with {@link isImeKey} itself, and
 * the ones that forget run the key that picks a candidate (Replace, run a line, check out a
 * branch, commit a cell edit). On Windows, CodeMirror's keymap can also consume a commit key
 * when there is no active composition, inserting a newline before the committed text reaches
 * the editor. Keep that key away from the keymap while leaving native editing and IME events alone.
 */
export function installImeKeyGuard(
  target: Window = window,
  { windowsEditorCommits = false, macEditorBackspace = false } = {},
): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (!isImeKey(e)) return;
    // WebKit can deliver keyup between compositionend and its 229 Backspace.
    // The IME already removed the marked text. A second delete would remove document text.
    const handledInEditor =
      (windowsEditorCommits || (macEditorBackspace && e.key === "Backspace")) &&
      !e.isComposing &&
      e.target instanceof Element &&
      e.target.closest('.cm-content[contenteditable="true"]');
    // The Esc that cancels a composition in an editor-based text field is the input method's
    // alone: Vim, the field's blur and a dialog's cancel would otherwise take it too.
    const cancelInField =
      e.key === "Escape" && e.target instanceof Element && e.target.closest("[data-editor-text-field]");
    if (isPlainTextField(e.target) || handledInEditor || cancelInField) e.stopImmediatePropagation();
  };
  target.addEventListener("keydown", onKeyDown, true);
  return () => target.removeEventListener("keydown", onKeyDown, true);
}

/**
 * The text a composition commits, without the syllable separators an IME displays when it
 * commits its raw letters (the commit is the composition text itself and plain ASCII):
 * switching macOS Pinyin to English mid-composition commits `ni hao` for `nihao`, and WeChat
 * Input Method commits `ni'hao`. The user never typed those spaces: Space picks a candidate
 * while composing. A `'` is a separator the user can type too (`xi'an`, not `xian`), so it is
 * dropped only when no `'` key went down during the composition (`quoteTyped`). Candidate
 * commits are returned unchanged. Only separators between letters count: macOS Korean 2-Set
 * commits a Space typed after Hangul as a composition of its own (` `), and the user did type
 * that one. A composition no key went down in (`keyTyped`) is kept whole: macOS Dictation
 * composes each phrase it hears, and its spaces are words, not syllable separators.
 */
export function typedImeCommit(
  commit: string,
  composition: string,
  { keyTyped, quoteTyped }: { keyTyped: boolean; quoteTyped: boolean },
): string {
  if (!keyTyped || commit !== composition || !/^[\x20-\x7e]+$/.test(commit)) return commit;
  const typed = commit.replace(/(\S) +(?=\S)/g, "$1");
  return quoteTyped ? typed : typed.replace(/([A-Za-z])'+(?=[A-Za-z])/g, "$1");
}

/** Whether a keydown is the `'` key, which Pinyin input methods take as a syllable separator. */
export const isQuoteKey = (e: KeyboardEvent) => e.code === "Quote" || e.key === "'";

declare module "react" {
  // oxlint-disable-next-line typescript/no-unused-vars -- matches React's HTMLAttributes<T> signature
  interface HTMLAttributes<T> {
    /** WHATWG HTML `writingsuggestions` attribute (inline predictive text in WebKit / Chromium). */
    writingsuggestions?: "true" | "false";
  }
}

export type EnterKeyHint = "enter" | "done" | "go" | "next" | "previous" | "search" | "send";

/**
 * CodeMirror `contentAttributes` for natural-language prose editors (Agent composer,
 * commit messages, PR review comments). Touch devices enable native OS autocorrect,
 * predictive text (including inline writing suggestions, overriding `<html
 * writingsuggestions="false">`), sentence capitalization, and spell check. Desktop
 * keeps `writingsuggestions="false"` to avoid macOS WebKit's closing-window candidate
 * crash (#9348).
 */
export function proseEditorAttributes(
  touch: boolean,
  { desktopSpellCheck = false, enterKeyHint }: { desktopSpellCheck?: boolean; enterKeyHint?: EnterKeyHint } = {},
): Record<string, string> {
  if (touch) {
    return {
      spellcheck: "true",
      autocorrect: "on",
      autocapitalize: "sentences",
      writingsuggestions: "true",
      ...(enterKeyHint ? { enterkeyhint: enterKeyHint } : {}),
    };
  }
  return {
    spellcheck: desktopSpellCheck ? "true" : "false",
    autocorrect: "off",
    autocapitalize: "off",
    writingsuggestions: "false",
  };
}

export interface ProseInputProps {
  spellCheck: boolean;
  autoComplete: "off";
  autoCorrect: "on" | "off";
  autoCapitalize: "sentences" | "off";
  enterKeyHint?: EnterKeyHint;
  writingsuggestions?: "true";
}

/**
 * HTML attributes for native `<textarea>` / `<input>` natural-language prose fields.
 * Touch devices enable OS autocorrect, predictive text, inline writing suggestions,
 * sentence capitalization, and spell check; desktop leaves `writingsuggestions`
 * inherited as `"false"` (#9348).
 */
export function proseInputProps(
  touch: boolean,
  { desktopSpellCheck = false, enterKeyHint }: { desktopSpellCheck?: boolean; enterKeyHint?: EnterKeyHint } = {},
): ProseInputProps {
  return {
    spellCheck: touch ? true : desktopSpellCheck,
    autoComplete: "off",
    autoCorrect: touch ? "on" : "off",
    autoCapitalize: touch ? "sentences" : "off",
    ...(touch ? { writingsuggestions: "true" as const } : {}),
    ...(touch && enterKeyHint ? { enterKeyHint } : {}),
  };
}
