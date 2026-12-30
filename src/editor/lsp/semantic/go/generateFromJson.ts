/** Generate › Type from JSON… in Go files, as in GoLand. */
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { create } from "zustand";
import type { GenerateEntry } from "../languages";
import { goTypeFromJson } from "./jsonType";

interface TypeFromJsonRequest {
  view: EditorView;
  /** The selected JSON, or empty. */
  json: string;
}

export const useTypeFromJson = create<{ request: TypeFromJsonRequest | null }>(() => ({ request: null }));

/** The selection without surrounding blanks when it is a JSON object or array. */
function selectedJson(state: EditorState): { from: number; to: number; text: string } | null {
  const { from, to } = state.selection.main;
  const selected = state.sliceDoc(from, to);
  const text = selected.trim();
  if (!/^[[{]/.test(text)) return null;
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const start = from + selected.indexOf(text);
  return { from: start, to: start + text.length, text };
}

export function openTypeFromJson(view: EditorView): void {
  if (view.state.readOnly) return;
  useTypeFromJson.setState({ request: { view, json: selectedJson(view.state)?.text ?? "" } });
}

export function goGenerateEntries(view: EditorView): GenerateEntry[] {
  if (view.state.readOnly) return [];
  return [
    { id: "go.typeFromJson", label: "Type from JSON…", icon: "symbol-struct", run: () => openTypeFromJson(view) },
  ];
}

/** A comment, a string, a rune, a bracket, a line end or any other character. */
const GO_TOKEN = /\/\/.*|\/\*[^]*?(?:\*\/|$)|`[^`]*(?:`|$)|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|[^]/g;

/** Whether the token at `pos` is code: outside strings and comments. */
function inCode(source: string, pos: number): boolean {
  for (const { 0: token, index } of source.matchAll(GO_TOKEN)) if (index + token.length > pos) return index === pos;
  return true;
}

/** The end of the first line at or after `pos` where a declaration can follow: not inside one, nor before the imports. */
function declarationEnd(source: string, pos: number): number {
  let depth = 0;
  let statement = "";
  let line = "";
  let found = -1;
  for (const { 0: token, index } of source.matchAll(GO_TOKEN)) {
    if (/^\/[/*]/.test(token)) {
      if (!line) line = "//";
    } else if (token !== "\n") {
      if (/[([{]/.test(token[0]!) && token.length === 1) depth++;
      else if (/[)\]}]/.test(token[0]!) && token.length === 1) depth = Math.max(0, depth - 1);
      if (/\S/.test(token)) {
        line = token;
        statement += token;
      } else if (statement) statement += " ";
    }
    if (token !== "\n") continue;
    // As in Go, a line that ends with an operator goes on; a comment belongs to the declaration under it.
    const open = depth > 0 || (line && line !== "//" && !/[\p{L}\p{Nd}_)\]}"'`]$/u.test(line));
    const attached = line === "//" && /^[ \t]*\S/.test(source.slice(index + 1, index + 200).split("\n")[0]!);
    if (!open && !attached) {
      if (/^(?:package|import)\b/.test(statement)) found = -1;
      if (found < 0 && index >= pos) found = index;
    }
    if (!open) statement = "";
    line = "";
  }
  return found < 0 || /^(?:package|import)\b/.test(statement) ? source.length : found;
}

/**
 * Writes the type for `json` after the declaration at the caret, or over the JSON itself when it is selected in
 * the code (pasted there). False when the JSON is neither an object nor an array.
 * @throws SyntaxError when `json` isn't JSON
 */
export function insertTypeFromJson(view: EditorView, json: string, name: string): boolean {
  const type = goTypeFromJson(json, name);
  if (!type) return false;
  const { state } = view;
  const source = state.doc.toString();
  const selected = selectedJson(state);
  let from = -1;
  let to = -1;
  let indent = "";
  let removed: { from: number; to: number } | null = null;
  const first = selected && state.doc.lineAt(selected.from);
  const last = selected && state.doc.lineAt(selected.to);
  if (
    first &&
    last &&
    !source.slice(first.from, selected.from).trim() &&
    !source.slice(selected.to, last.to).trim() &&
    inCode(source, selected.from)
  ) {
    from = first.from;
    to = last.to;
    indent = source.slice(first.from, selected.from);
    // Above the package clause or an import the type can't stay where the JSON is.
    if (/^(?:package|import)\b/m.test(source.slice(to))) {
      removed = { from, to: to + /^\n*/.exec(source.slice(to))![0].length };
      indent = "";
    }
  }
  if (from < 0 || removed) {
    to = declarationEnd(source, removed?.to ?? state.selection.main.head);
    const line = state.doc.lineAt(to);
    from = line.text.trim() ? to : line.from;
  }
  const before = source.slice(0, from);
  const after = source.slice(to);
  const lead = indent || !before.trim() ? "" : "\n".repeat(2 - /\n{0,2}$/.exec(before)![0].length);
  const trail = indent ? "" : after.trim() ? "\n".repeat(2 - /^\n{0,2}/.exec(after)![0].length) : after ? "" : "\n";
  const text = type.replaceAll("\n", `\n${indent}`);
  view.dispatch({
    changes: [...(removed ? [removed] : []), { from, to, insert: `${lead}${indent}${text}${trail}` }],
    selection: {
      anchor: from + lead.length + indent.length + text.length - (removed ? removed.to - removed.from : 0),
    },
    userEvent: "input",
    scrollIntoView: true,
  });
  return true;
}
