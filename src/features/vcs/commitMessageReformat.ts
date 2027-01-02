import { isolateHistory } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { fieldEcho } from "@/editor/TextField";
import { setContext } from "@/platform/context";
import { workflowSettings } from "@/platform/workflowSettings";
import { useCommit } from "./commitStore";
import { AUTHOR_TRAILER_RE } from "./commitTrailers";

const LIST_ITEM_RE = /^(?:[-*+]\s|\d+[.)]\s)/;
const QUOTE_OR_COMMENT_RE = /^[>#]/;
// Git trailer lines: `Token: value` or `Token #value` (`Signed-off-by:`, `Fixes: #12`,
// `Closes #8325`), plus Conventional Commits' `BREAKING CHANGE:` footer.
const TRAILER_RE = /^(?:BREAKING CHANGE|[A-Za-z][A-Za-z0-9-]*)(?::\s|\s#)/;
/** The line `git cherry-pick -x` adds, which git reads as a trailer. */
const CHERRY_PICK_RE = /^\(cherry picked from commit [0-9a-f]+\)$/;
const TABLE_ROW_RE = /^\|.*\|\s*$/;
const TABLE_DIVIDER_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
/** A link in a reference list, alone on its line: `[1] https://…`, `[docs]: https://… "title"`. */
const LINK_REFERENCE_RE =
  /^\[(?:\^?\d+\]\s+<?[a-z][a-z0-9+.-]*:\/\/\S+|[^\]]+\]:\s+(?:<[^<>]+>|[^\s<>]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/i;
/** A numbered note: `[1] text`, `[^1]: text`. */
const NOTE_RE = /^\[\^?\d+\]:?(?:\s|$)/;
/** A Markdown code fence: three or more backticks or tildes; backticks take no info string with a backtick. */
const FENCE_RE = /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/;

function isPreservedBodyLine(line: string): boolean {
  if (line.trim() === "") return true;
  if (/^\s/.test(line)) return true;
  if (LIST_ITEM_RE.test(line)) return true;
  if (QUOTE_OR_COMMENT_RE.test(line)) return true;
  if (TRAILER_RE.test(line) || AUTHOR_TRAILER_RE.test(line) || CHERRY_PICK_RE.test(line)) return true;
  return false;
}

/**
 * Which of `breaks` (offsets of spaces in `text`, ascending) to wrap at so that the line fits `limit`.
 * Avoids starting the next line with what would read as a quote, a list item or a trailer. Never
 * starts it with `#`, even if the line gets too long: git drops such a line as a comment when the
 * message is edited again.
 */
export function findLineBreak(text: string, breaks: readonly number[], limit: number): number | undefined {
  const isKept = (at: number) => text[at + 1] !== "#";
  const fitting = breaks.filter((at) => at <= limit).reverse();
  return (
    fitting.find((at) => !isPreservedBodyLine(text.slice(at + 1))) ??
    fitting.find(isKept) ??
    breaks.find((at) => at > limit && isKept(at))
  );
}

function wrapParagraph(lines: readonly string[], limit: number): string[] {
  const words: string[] = [];
  for (const word of lines.join(" ").trim().split(/\s+/).filter(Boolean)) {
    // Keep a `[1]` in a sentence with the word before it: at the start of a line it would read as a note.
    const cited = NOTE_RE.test(word) ? `${words.at(-1)} ${word}` : "";
    if (words.length > 0 && cited && cited.length <= limit) words[words.length - 1] = cited;
    else words.push(word);
  }
  const wrapped: string[] = [];
  while (words.length > 0) {
    const text = words.join(" ");
    let end = -1;
    const breaks = words.slice(0, -1).map((word) => (end += word.length + 1));
    const at = text.length > limit ? findLineBreak(text, breaks, limit) : undefined;
    wrapped.push(text.slice(0, at));
    words.splice(0, at === undefined ? words.length : breaks.indexOf(at) + 1);
  }
  return wrapped;
}

/**
 * Re-wraps prose paragraphs in the commit message body to `limit` columns at word boundaries.
 * Leaves the subject line, blank lines, fenced and indented blocks, list items, quotes/comments, table
 * rows, lists of links (`[1] https://…`), and git trailer lines (`Signed-off-by:`, `Fixes: #12`,
 * `Closes #8325`, `BREAKING CHANGE:`, …) untouched, so the trailer block keeps its place at the end.
 * Each numbered note (`[1] text`) is a paragraph of its own.
 */
export function reformatCommitMessage(message: string, limit: number): string {
  if (limit < 1 || !message.includes("\n")) return message;
  const lines = message.split("\n");
  const out: string[] = [lines[0]!];
  let paragraph: string[] = [];
  let inNote = false;
  let fence: string | null = null;

  const flush = () => {
    inNote = false;
    if (paragraph.length === 0) return;
    out.push(...wrapParagraph(paragraph, limit));
    paragraph = [];
  };

  // Without outer pipes, only a divider distinguishes a table from prose containing pipes.
  let tableEnd = 0;
  const isTableRow = (i: number) => {
    if (i <= tableEnd) return true;
    const line = lines[i] ?? "";
    if (!line.includes("|")) return false;
    if (TABLE_DIVIDER_RE.test(lines[i + 1] ?? "")) {
      tableEnd = i + 1;
      while (lines[tableEnd + 1]?.includes("|")) tableEnd++;
      return true;
    }
    return TABLE_ROW_RE.test(line) && (TABLE_ROW_RE.test(lines[i - 1]!) || TABLE_ROW_RE.test(lines[i + 1] ?? ""));
  };
  // A link with more prose below it is part of a sentence.
  const isLinkEntry = (i: number) => {
    if (!LINK_REFERENCE_RE.test(lines[i]!)) return false;
    const next = lines[i + 1] ?? "";
    const isEntry = LINK_REFERENCE_RE.test(next) || NOTE_RE.test(next);
    return isEntry || FENCE_RE.test(next) || isPreservedBodyLine(next) || isTableRow(i + 1);
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const [, marker, info] = FENCE_RE.exec(line) ?? [];
    const inFence = fence !== null;
    if (fence === null) fence = marker ?? null;
    else if (marker?.startsWith(fence) && !info!.trim()) fence = null;
    if (inFence || marker || isPreservedBodyLine(line) || isTableRow(i) || isLinkEntry(i)) {
      flush();
      out.push(line);
    } else {
      if (NOTE_RE.test(line) && (paragraph.length === 0 || inNote)) {
        flush();
        inNote = true;
      }
      paragraph.push(line);
    }
  }
  flush();

  return out.join("\n");
}

type ViewGetter = () => EditorView | null;

const mountedFields = new Set<ViewGetter>();
let focusedField: ViewGetter | null = null;
let lastField: ViewGetter | null = null;

export function registerCommitMessageField(getView: ViewGetter): () => void {
  mountedFields.add(getView);
  lastField = getView;
  return () => {
    mountedFields.delete(getView);
    if (focusedField === getView) {
      focusedField = null;
      setContext("commitMessageFocus", false);
    }
    if (lastField === getView) {
      let next: ViewGetter | null = null;
      for (const item of mountedFields) next = item;
      lastField = next;
    }
  };
}

export function setCommitMessageFocus(getView: ViewGetter, focused: boolean): void {
  if (focused) {
    focusedField = getView;
    lastField = getView;
    setContext("commitMessageFocus", true);
  } else if (focusedField === getView) {
    focusedField = null;
    setContext("commitMessageFocus", false);
  }
}

/**
 * Re-wraps the commit message body to `vcs.commit.bodyLimit` when `limitBody` is on.
 * Dispatches as a single isolated CodeMirror history entry when a live field is mounted so
 * one Undo restores the message.
 */
export function reformatActiveCommitMessage(explicitView?: EditorView | null): boolean {
  const { limitBody, bodyLimit } = workflowSettings().vcs.commit;
  if (!limitBody) return false;
  const current = useCommit.getState().message;
  const next = reformatCommitMessage(current, bodyLimit);
  if (next === current) return false;

  const view = explicitView ?? focusedField?.() ?? lastField?.() ?? null;
  if (view && view.state.doc.toString() === current) {
    const caret = Math.min(view.state.selection.main.head, next.length);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: next },
      selection: EditorSelection.cursor(caret),
      annotations: [fieldEcho.of(true), isolateHistory.of("full")],
    });
  }
  useCommit.setState({ message: next });
  return true;
}
