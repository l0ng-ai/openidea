/**
 * "Expand into separate table" of IDEA's TOML plugin: `a = { x = 1 }` at the caret becomes `[a]` with
 * `x = 1` under it. The table goes below the other keys of its section, which would belong to it otherwise.
 */
import { isolateHistory } from "@codemirror/commands";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

const MAX_CHARS = 100_000;
const MAX_DEPTH = 32;

const KEY_PART = String.raw`(?:[\w-]+|"(?:[^"\\\n]|\\[^\n])*"|'[^'\n]*')`;
const KEY = new RegExp(String.raw`${KEY_PART}(?:[ \t]*\.[ \t]*${KEY_PART})*`, "y");
const STRING =
  /"""(?:[^"\\]|\\[^]|"(?!""))*"{3,5}|'''(?:[^']|'(?!''))*'{3,5}|"(?!"")(?:[^"\\\n]|\\[^\n])*"|'(?!'')[^'\n]*'/y;
const SCALAR = /\d{4}-\d\d-\d\d \d\d:[^\s,[\]{}#"'=]+|[^\s,[\]{}#"'=]+/y;
const BLANK = /[ \t]*/y;
/** Blanks, line breaks and comments. */
const GAP = /(?:\s|#.*)*/y;
const LINE_END = /[ \t]*(#.*)?(?:\n|$)/y;

interface Entry {
  key: string;
  from: number;
  /** The end of the value. */
  to: number;
  /** The entries of an inline table; none for another value or a table with a comment inside. */
  table?: string[];
}

interface Section {
  /** The key of its header, empty above the first one. */
  name: string;
  indent: string;
  entries: Entry[];
}

/** Thrown for text that isn't valid TOML. */
class Unreadable extends Error {}

/** The section around `pos`; null if `pos` isn't in one of its entries. */
function sectionAt(text: string, pos: number): Section | null {
  let at = 0;
  const read = (pattern: RegExp): string | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match) at += match[0].length;
    return match && match[0];
  };
  const need = (pattern: RegExp): string => {
    const found = read(pattern);
    if (found === null) throw new Unreadable();
    return found;
  };
  const eat = (token: string): boolean => {
    read(BLANK);
    if (!text.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };
  const expect = (token: string) => {
    if (!eat(token)) throw new Unreadable();
  };

  const entry = (depth: number): Entry => {
    const from = at;
    const key = need(KEY);
    expect("=");
    const table = value(depth);
    return { key, from, to: at, table };
  };
  /** Reads a value; the entries if it is an inline table. */
  const value = (depth: number): string[] | undefined => {
    if (depth > MAX_DEPTH) throw new Unreadable();
    const close = eat("[") ? "]" : eat("{") ? "}" : null;
    if (!close) {
      if (read(STRING) === null) need(SCALAR);
      return undefined;
    }
    const entries: string[] = [];
    let comment = false;
    const gap = () => (comment = need(GAP).includes("#") || comment);
    for (gap(); !eat(close); gap()) {
      if (close === "}") {
        const { from, to } = entry(depth + 1);
        entries.push(text.slice(from, to));
      } else value(depth + 1);
      gap();
      if (!eat(",") && text[at] !== close) throw new Unreadable();
    }
    return close === "}" && !comment ? entries : undefined;
  };

  let section: Section = { name: "", indent: "", entries: [] };
  for (need(GAP); at < text.length; need(GAP)) {
    const from = at;
    if (eat("[")) {
      if (from > pos) break;
      const array = text[at] === "[";
      if (array) at++;
      read(BLANK);
      const name = need(KEY);
      expect(array ? "]]" : "]");
      section = { name, indent: text.slice(text.lastIndexOf("\n", from) + 1, from), entries: [] };
    } else section.entries.push(entry(0));
    need(LINE_END);
  }
  return section.entries.some((e) => e.from <= pos && pos <= e.to) ? section : null;
}

interface Edit {
  changes: ChangeSpec;
  /** The end of the new table, after the changes. */
  caret: number;
}

function expandEdit(state: EditorState): Edit | null {
  const { head, empty } = state.selection.main;
  const { doc } = state;
  if (!empty || doc.length > MAX_CHARS || !doc.lineAt(head).text.trim()) return null;
  const section = sectionAt(doc.toString(), head);
  if (!section) return null;
  const { name, indent, entries } = section;
  const index = entries.findIndex((e) => e.from <= head && head <= e.to);
  const { key, from, to, table } = entries[index]!;
  if (!table) return null;

  const isComment = (line: number) => /^\s*#/.test(doc.line(line).text);
  const isBlank = (line: number) => line < 1 || line > doc.lines || !doc.line(line).text.trim();
  const first = doc.lineAt(from);
  const last = doc.lineAt(to);
  const comment = doc.sliceString(to, last.to).trim();
  const lines = [
    `${indent}[${name && `${name}.`}${key}]${comment && ` ${comment}`}`,
    ...table.map((entry) => doc.sliceString(first.from, from) + entry),
  ].join("\n");

  const after = entries.at(-1)!;
  if (after === entries[index]) {
    // Stays where it is, below its comment.
    const above = first.number - 1;
    const gap = isBlank(above) || isComment(above) ? "" : "\n";
    const insert = gap + lines;
    return {
      changes: { from: first.from, to: last.to, insert: insert + (isBlank(last.number + 1) ? "" : "\n") },
      caret: first.from + insert.length,
    };
  }

  // The comment above goes along, except one that starts the file.
  let top = first.number;
  const previous = index ? doc.lineAt(entries[index - 1]!.to).number : 0;
  while (top - 1 > previous && isComment(top - 1)) top--;
  if (top === 1) top = first.number;
  const start = doc.line(top).from;
  // One of two blank lines around the entry goes too.
  const end = last.number + (isBlank(top - 1) && isBlank(last.number + 1) ? 2 : 1);

  // A comment right below the last entry stays with it, unless it is on top of the next header.
  let bottom = doc.lineAt(after.to).number;
  let below = bottom + 1;
  while (below <= doc.lines && isComment(below)) below++;
  if (isBlank(below)) bottom = below - 1;
  const target = doc.line(bottom).to;
  const removed = { from: start, to: doc.line(end).from };
  const insert = `\n\n${doc.sliceString(start, first.from)}${lines}`;
  return {
    changes: [removed, { from: target, insert: insert + (isBlank(bottom + 1) ? "" : "\n") }],
    caret: target - (removed.to - removed.from) + insert.length,
  };
}

export function tomlInlineTableIntentions(view: EditorView): ContributedIntention[] {
  const plan = (): Edit | null => {
    if (view.state.readOnly || docOf(view)?.readOnly) return null;
    try {
      return expandEdit(view.state);
    } catch (error) {
      if (error instanceof Unreadable) return null;
      throw error;
    }
  };
  if (!plan()) return [];
  return [
    {
      id: "toml.expandInlineTable",
      label: tx("Expand into separate table"),
      icon: "bulb",
      run: () => {
        // The document or caret may have moved since the list was shown.
        const edit = plan();
        if (!edit) return;
        view.dispatch({
          changes: edit.changes,
          selection: { anchor: edit.caret },
          annotations: isolateHistory.of("full"),
          scrollIntoView: true,
          userEvent: "input",
        });
      },
    },
  ];
}
