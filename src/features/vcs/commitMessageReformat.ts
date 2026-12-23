import { isolateHistory } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { fieldEcho } from "@/editor/TextField";
import { setContext } from "@/platform/context";
import { workflowSettings } from "@/platform/workflowSettings";
import { useCommit } from "./commitStore";

const LIST_ITEM_RE = /^(?:[-*+]\s|\d+[.)]\s)/;
const QUOTE_OR_COMMENT_RE = /^[>#]/;
// Git trailer lines: `Token: value` or `Token #value` (`Signed-off-by:`, `Fixes: #12`,
// `Closes #8325`), plus Conventional Commits' `BREAKING CHANGE:` footer.
const TRAILER_RE = /^(?:BREAKING CHANGE|[A-Za-z][A-Za-z0-9-]*)(?::\s|\s#)/;
/** A Markdown code fence: three or more backticks or tildes; backticks take no info string with a backtick. */
const FENCE_RE = /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/;

function isPreservedBodyLine(line: string): boolean {
  if (line.trim() === "") return true;
  if (/^\s/.test(line)) return true;
  if (LIST_ITEM_RE.test(line)) return true;
  if (QUOTE_OR_COMMENT_RE.test(line)) return true;
  if (TRAILER_RE.test(line)) return true;
  return false;
}

function wrapParagraph(lines: readonly string[], limit: number): string[] {
  const words = lines.join(" ").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const wrapped: string[] = [];
  let current = words[0]!;
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (current.length + 1 + word.length <= limit) {
      current += ` ${word}`;
    } else {
      wrapped.push(current);
      current = word;
    }
  }
  wrapped.push(current);
  return wrapped;
}

/**
 * Re-wraps prose paragraphs in the commit message body to `limit` columns at word boundaries.
 * Leaves the subject line, blank lines, fenced and indented blocks, list items, quotes/comments, and
 * git trailer lines (`Signed-off-by:`, `Fixes: #12`, `Closes #8325`, `BREAKING CHANGE:`, …)
 * untouched, so the trailer block keeps its place at the end.
 */
export function reformatCommitMessage(message: string, limit: number): string {
  if (limit < 1 || !message.includes("\n")) return message;
  const lines = message.split("\n");
  const out: string[] = [lines[0]!];
  let paragraph: string[] = [];
  let fence: string | null = null;

  const flush = () => {
    if (paragraph.length === 0) return;
    out.push(...wrapParagraph(paragraph, limit));
    paragraph = [];
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const [, marker, info] = FENCE_RE.exec(line) ?? [];
    const inFence = fence !== null;
    if (fence === null) fence = marker ?? null;
    else if (marker?.startsWith(fence) && !info!.trim()) fence = null;
    if (inFence || marker || isPreservedBodyLine(line)) {
      flush();
      out.push(line);
    } else {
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
