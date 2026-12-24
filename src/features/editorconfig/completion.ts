/**
 * Completion in `.editorconfig`: `root` above the first section, the properties the IDE applies
 * (`ide-workspace::editorconfig`) inside one, and the values of each after its `=`.
 */
import {
  pickedCompletion,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { EditorSelection, EditorState, type Extension, type SelectionRange, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { editorPrefs, ENCODING_CHOICES } from "@/platform/editorSettings";
import { basename } from "@/platform/project";

export const FLAG = ["true", "false"];
const [UTF8, ...ENCODINGS] = ENCODING_CHOICES.map(([label]) => label);

/** The properties the IDE applies, with their usual values. */
export const PROPERTIES = new Map<string, readonly string[]>([
  ["indent_style", ["space", "tab"]],
  ["indent_size", ["2", "4", "8", "tab"]],
  ["tab_width", ["2", "4", "8"]],
  ["end_of_line", ["lf", "crlf", "cr"]],
  ["charset", [UTF8!, "utf-8-bom", "latin1", ...ENCODINGS]],
  ["trim_trailing_whitespace", FLAG],
  ["insert_final_newline", FLAG],
  ["max_line_length", ["off"]],
]);

const SECTION = /^\s*\[.*\]\s*$/;
const KEY = /^\s*([\w-]+)\s*[=:]/;

/** The section around `line` (null above the first one) and the keys its other lines set. */
function sectionAt(doc: Text, line: number): { header: string | null; keys: Set<string> } {
  const keys = new Set<string>();
  const add = (text: string) => {
    const key = KEY.exec(text)?.[1];
    if (key) keys.add(key.toLowerCase());
  };
  let header: string | null = null;
  for (let n = line - 1; n >= 1 && header === null; n--) {
    const { text } = doc.line(n);
    if (SECTION.test(text)) header = text;
    else add(text);
  }
  for (let n = line + 1; n <= doc.lines; n++) {
    const { text } = doc.line(n);
    if (SECTION.test(text)) break;
    add(text);
  }
  return { header, keys };
}

/**
 * Replaces the whole word at each caret, and after a name with nothing behind it writes ` = `
 * and lists the values.
 */
function applyWord(view: EditorView, completion: Completion, from: number, to: number) {
  const { state } = view;
  const typed = state.sliceDoc(from, to);
  const change = state.changeByRange((range) => {
    const { head } = range;
    const line = state.doc.lineAt(head);
    const start = head - typed.length;
    if (!range.empty || start < line.from || state.sliceDoc(start, head) !== typed) return { range };
    const end = head + /^[\w-]*/.exec(state.sliceDoc(head, line.to))![0].length;
    const bare = completion.type === "property" && !state.sliceDoc(end, line.to).trim();
    const insert = bare ? `${completion.label} = ` : completion.label;
    return {
      changes: { from: start, to: bare ? line.to : end, insert },
      range: EditorSelection.cursor(start + insert.length),
    };
  });
  view.dispatch(change, {
    scrollIntoView: true,
    userEvent: "input.complete",
    annotations: pickedCompletion.of(completion),
  });
  if (afterSeparator(view.state, view.state.selection.main) && editorPrefs().completion.autoPopup)
    setTimeout(() => startCompletion(view), 0);
}

/** Whether the caret ends a line that has only a name and the ` = ` written after it. */
function afterSeparator(state: EditorState, { empty, head }: SelectionRange): boolean {
  const line = state.doc.lineAt(head);
  return empty && head === line.to && /^\s*[\w-]+ = $/.test(line.text);
}

export function editorConfigCompletion(ctx: CompletionContext): CompletionResult | null {
  const { doc } = ctx.state;
  const line = doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);

  const name = /^\s*([\w-]*)$/.exec(before)?.[1];
  if (name !== undefined) {
    if (!name && !ctx.explicit) return null;
    const { header, keys } = sectionAt(doc, line.number);
    const options = (header === null ? ["root"] : [...PROPERTIES.keys()])
      .filter((key) => !keys.has(key))
      .map((label): Completion => ({ label, type: "property", apply: applyWord }));
    return options.length ? { from: ctx.pos - name.length, options, validFor: /^[\w-]*$/ } : null;
  }

  const value = /^\s*([\w-]+)\s*[=:]\s*([\w-]*)$/.exec(before);
  if (!value) return null;
  const key = value[1]!.toLowerCase();
  const inSection = sectionAt(doc, line.number).header !== null;
  const own = inSection ? PROPERTIES.get(key) : key === "root" ? FLAG : undefined;
  if (!own) return null;
  const values = inSection ? [...own, "unset"] : own;
  const typed = value[2]!;
  // A value typed in full needs no list: Enter goes on to the next line.
  const open = (text: string) => /^[\w-]+$/.test(text) && !values.includes(text.toLowerCase());
  if (!ctx.explicit && !open(typed)) return null;
  return {
    from: ctx.pos - typed.length,
    // `sortText` keeps the usual values first; without it the lookup sorts by name.
    options: values.map((label, i) => ({
      label,
      type: "constant",
      apply: applyWord,
      sortText: String.fromCharCode(65 + i),
    })),
    validFor: open,
  };
}

/** A separator typed right after an inserted ` = ` (the key that picked the name, or habit) is not added again. */
const typeOverSeparator = EditorView.inputHandler.of(
  ({ state }, _from, _to, text) =>
    /^[=: ]$/.test(text) && state.selection.ranges.every((r) => afterSeparator(state, r)),
);

export function editorConfigCompletionExtension(doc: EditorDocContext): Extension {
  if (basename(doc.path) !== ".editorconfig" || doc.virtual || doc.readOnly) return [];
  return [EditorState.languageData.of(() => [{ openideaCompletion: editorConfigCompletion }]), typeOverSeparator];
}
