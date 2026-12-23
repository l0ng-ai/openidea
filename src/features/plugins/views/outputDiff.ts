import type { ChangeSpec, EditorState } from "@codemirror/state";

/** The host's bound on an output channel, in UTF-8 bytes. */
const CHANNEL_MAX_BYTES = 1 << 20;
const ANCHOR_CHARS = 1024;
/** A log of identical lines matches the anchor everywhere; past this, replacing is cheaper than searching. */
const MAX_ATTEMPTS = 32;

/** Changes that turn a log showing `shown` into one showing `next`; null when nothing changed. */
export function outputChanges(state: EditorState, shown: string | null, next: string): ChangeSpec | null {
  const replace = { from: 0, to: state.doc.length, insert: next };
  if (shown === null) return replace;
  if (next === shown) return null;

  // Document positions can't come from the raw text: CodeMirror stores "\r\n" as one line break.
  // For the same reason a "\n" completing a pair split across writes is already shown.
  const append = (tail: string) => ({
    from: state.doc.length,
    insert: shown.endsWith("\r") && tail.startsWith("\n") ? tail.slice(1) : tail,
  });
  if (next.startsWith(shown)) return append(next.slice(shown.length));

  // The host only drops the head of a full channel; a UTF-16 unit is at most 3 UTF-8 bytes.
  if (next.length * 3 < CHANNEL_MAX_BYTES) return replace;
  const anchor = next.slice(0, ANCHOR_CHARS);
  let k = shown.indexOf(anchor, 1);
  for (let attempt = 0; k !== -1 && attempt < MAX_ATTEMPTS; attempt++, k = shown.indexOf(anchor, k + 1)) {
    if (!next.startsWith(shown.slice(k))) continue;
    if (shown[k - 1] === "\r" && shown[k] === "\n") return replace;
    return [{ from: 0, to: state.toText(shown.slice(0, k)).length }, append(next.slice(shown.length - k))];
  }
  return replace;
}
