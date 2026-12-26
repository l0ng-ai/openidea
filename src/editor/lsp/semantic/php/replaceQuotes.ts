/**
 * PhpStorm's Replace quotes: turns the string literal at the caret from single- to double-quoted
 * and back, re-escaping its text so its value stays the same. Not offered on a double-quoted
 * string that interpolates variables or uses an escape a single-quoted string can't express.
 */
import { language, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";

/** One character of a literal's value and the source text that spells it. */
export interface Char {
  value: string;
  from: number;
  to: number;
}

/** The optional `b`/`B` prefix, quote and body of a quoted PHP string literal, or null for another token. */
export function quotedString(text: string): { prefix: number; quote: "'" | '"'; body: string } | null {
  const prefix = /^[bB]?/.exec(text)![0].length;
  const quote = text[prefix];
  if ((quote !== "'" && quote !== '"') || text.length < prefix + 2 || !text.endsWith(quote)) return null;
  return { prefix, quote: quote === "'" ? "'" : '"', body: text.slice(prefix + 1, -1) };
}

/** The value of a single-quoted body: only `\\` and `\'` are escapes. */
export function singleQuotedChars(body: string): Char[] | null {
  const out: Char[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === "\\" && (body[i + 1] === "\\" || body[i + 1] === "'")) {
      out.push({ value: body[i + 1]!, from: i, to: i + 2 });
      i++;
    } else if (c === "\\" && i === body.length - 1) return null;
    else out.push({ value: c, from: i, to: i + 1 });
  }
  return out;
}

/** The value of a double-quoted body, or null when it interpolates or needs a double-quoted escape. */
export function doubleQuotedChars(body: string): Char[] | null {
  const out: Char[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    const next = body[i + 1];
    if (c === "\\") {
      if (next === undefined) return null;
      if (next === "\\" || next === '"' || next === "$") {
        out.push({ value: next, from: i, to: i + 2 });
        i++;
        continue;
      }
      if (startsEscape(next, body[i + 2])) return null;
    } else if ((c === "$" && startsVariable(next)) || (c === "{" && next === "$")) return null;
    out.push({ value: c, from: i, to: i + 1 });
  }
  return out;
}

/** Whether `$` followed by `next` is interpolated: `$name` or `${name}` (PHP names may start with any non-ASCII letter). */
export const startsVariable = (next: string | undefined) =>
  !!next && (/[A-Za-z_{]/.test(next) || next.charCodeAt(0) >= 0x80);

/** Whether a backslash followed by `next` and `after` is a double-quoted escape other than `\\`, `\"` or `\$`. */
export function startsEscape(next: string | undefined, after: string | undefined): boolean {
  if (next && "nrtvef01234567".includes(next)) return true;
  if (next === "x") return /[0-9A-Fa-f]/.test(after ?? "");
  return next === "u" && after === "{";
}

/** How `chars[k]` is spelled in a literal quoted with `quote`. */
export function spelled(chars: readonly Char[], k: number, quote: "'" | '"'): string {
  const c = chars[k]!.value;
  const next = chars[k + 1]?.value;
  if (quote === "'") {
    if (c === "'") return "\\'";
    // A backslash stays single unless it would escape what follows it.
    return c === "\\" && (next === undefined || next === "\\" || next === "'") ? "\\\\" : c;
  }
  if (c === '"' || c === "$") return `\\${c}`;
  if (c !== "\\") return c;
  const escapes =
    next === undefined || next === "\\" || next === '"' || next === "$" || startsEscape(next, chars[k + 2]?.value);
  return escapes ? "\\\\" : c;
}

/** The edits that swap the quotes of the PHP string literal at `pos`, or null when none is there or it can't be swapped. */
export function replaceQuotesChanges(state: EditorState, pos: number): ChangeSpec[] | null {
  const tree = syntaxTree(state);
  const php = state.facet(language);
  for (const side of [1, -1] as const) {
    // Strings of embedded HTML and JavaScript have their own escapes.
    if (!php?.isActiveAt(state, pos, side)) continue;
    let node = tree.resolveInner(pos, side);
    while (node.name !== "String" && node.parent) node = node.parent;
    if (node.name !== "String") continue;
    const text = state.sliceDoc(node.from, node.to);
    const literal = quotedString(text);
    if (!literal) continue;
    const { prefix, quote, body } = literal;
    const bodyFrom = node.from + prefix + 1;
    const chars = quote === "'" ? singleQuotedChars(body) : doubleQuotedChars(body);
    if (!chars) continue;
    const target = quote === "'" ? '"' : "'";
    const changes: ChangeSpec[] = [{ from: bodyFrom - 1, to: bodyFrom, insert: target }];
    chars.forEach((c, k) => {
      const insert = spelled(chars, k, target);
      if (insert !== body.slice(c.from, c.to)) changes.push({ from: bodyFrom + c.from, to: bodyFrom + c.to, insert });
    });
    changes.push({ from: node.to - 1, to: node.to, insert: target });
    return changes;
  }
  return null;
}

export function phpReplaceQuotesIntentions(view: EditorView): ContributedIntention[] {
  const { main } = view.state.selection;
  if (!main.empty || !replaceQuotesChanges(view.state, main.head)) return [];
  return [
    {
      id: "php.replaceQuotes",
      label: tx("Replace quotes"),
      icon: "bulb",
      // The document may have changed while the popup waited for the language server.
      run: () => {
        const changes = replaceQuotesChanges(view.state, view.state.selection.main.head);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
