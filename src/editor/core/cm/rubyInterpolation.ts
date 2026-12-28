/** Settings › Smart Keys › Ruby: `#` typed in a string that interpolates starts `#{|}`. */
import { EditorSelection, type Extension } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";

interface Code {
  kind: "code";
  /** Braces open inside this `#{…}`. */
  depth: number;
}

interface Literal {
  kind: "literal";
  interpolates: boolean;
  /** The closing delimiter; a heredoc ends at a line holding its tag instead. */
  close?: string;
  /** The opening bracket of `%(…)`, which nests. */
  open?: string;
  depth: number;
  heredoc?: { tag: string; indented: boolean };
}

export const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
/** Words an operand follows, so `/`, `%` and `?` after them open a literal. */
export const OPERAND_KEYWORDS = new Set(
  "and begin case do else elsif ensure if in not or rescue return then unless until when while yield".split(" "),
);
const HEREDOC = /<<([~-]?)(?:(["'`])(.+?)\2|([\p{L}_][\p{L}\p{N}_]*))/uy;
const PERCENT = /%([qQwWiIxrs]?)([^\p{L}\p{N}\s])/uy;
const WORD = /[\p{L}\p{N}_]+(?:[?!](?![=~]))?/uy;
const METHOD_NAME = /\s+(?:[\p{L}_][\p{L}\p{N}_]*\.)?[^\s(;]+/uy;

function matchAt(re: RegExp, text: string, pos: number): RegExpExecArray | null {
  re.lastIndex = pos;
  return re.exec(text);
}

/** `list <<ITEM` is a heredoc only when a line below holds its tag. */
function endsHeredoc(text: string, from: number, tag: string): boolean {
  for (let at = text.indexOf(tag, text.indexOf("\n", from)); at >= 0; at = text.indexOf(tag, at + 1))
    if (
      /\n[ \t]*$/.test(text.slice(Math.max(0, at - 200), at)) &&
      /^\r?(\n|$)/.test(text.slice(at + tag.length, at + tag.length + 2))
    )
      return true;
  return false;
}

/** Where a caret is: in a literal that interpolates, in a `#{…}` whose next `}` ends it, or in any code. */
type Place = "interpolates" | "interpolation" | "code";

/**
 * Whether each of `positions` (ascending) is in a `place`. `#{` interpolates in `"…"`, `` `…` ``,
 * `/…/`, `%(…)`, `%Q %W %I %x %r` or a heredoc whose tag has no single quotes, and not after a
 * backslash. The Ruby mode tags single- and double-quoted strings alike, so its tree can't tell.
 */
export function rubyPlaces(text: string, positions: readonly number[], place: Place): boolean {
  const stack: (Code | Literal)[] = [{ kind: "code", depth: 0 }];
  /** Heredocs opened on this line; their bodies start on the next one. */
  let heredocs: Literal[] = [];
  /** An operand comes next (`x = /re/`), or has just ended (`a / b`). */
  let operand = true;
  let next = 0;
  let lineEnd = -1;
  /** `ch` comes again on the line, after the character at `i`. */
  const closesOnLine = (ch: string) => {
    if (lineEnd < i) lineEnd = text.indexOf("\n", i);
    if (lineEnd < 0) lineEnd = text.length;
    const at = text.indexOf(ch, i + 2);
    return at >= 0 && at < lineEnd;
  };
  const tags = new Map<string, boolean>();
  const hasTag = (tag: string) => {
    let found = tags.get(tag);
    if (found === undefined) tags.set(tag, (found = endsHeredoc(text, i, tag)));
    return found;
  };
  let i = 0;
  while (next < positions.length) {
    const frame = stack.at(-1)!;
    const lineStart = i === 0 || text[i - 1] === "\n";
    if (frame.kind === "literal" && frame.heredoc && lineStart) {
      const eol = text.indexOf("\n", i);
      const line = text.slice(i, eol < 0 ? text.length : eol).replace(/\r$/, "");
      if ((frame.heredoc.indented ? line.trimStart() : line) === frame.heredoc.tag) {
        stack.pop();
        // The next body, if any, starts right after this line.
        i += line.length;
        if (stack.at(-1)!.kind === "literal") i = eol < 0 ? text.length : eol + 1;
        if (positions[next]! < i) return false;
        continue;
      }
    }
    if (positions[next]! < i) return false;
    if (positions[next] === i) {
      const here =
        frame.kind === "literal"
          ? frame.interpolates && "interpolates"
          : stack.length > 1 && !frame.depth && "interpolation";
      if (place === "code" ? frame.kind !== "code" : here !== place) return false;
      next++;
      continue;
    }
    if (i >= text.length) return false;
    const ch = text[i]!;

    if (frame.kind === "literal") {
      if (ch === "\\" && (!frame.heredoc || frame.interpolates)) i += 2;
      else if (frame.interpolates && text.startsWith("#{", i)) {
        stack.push({ kind: "code", depth: 0 });
        operand = true;
        i += 2;
      } else {
        if (ch === frame.open) frame.depth++;
        else if (ch === frame.close && frame.depth-- === 0) {
          stack.pop();
          operand = false;
        }
        i++;
      }
      continue;
    }

    if (ch === "\n") {
      stack.push(...heredocs.reverse());
      heredocs = [];
      operand = true;
      i++;
    } else if (/\s/.test(ch)) i++;
    else if (lineStart && /^=begin(?!\S)/.test(text.slice(i, i + 7))) {
      const end = /^=end(?!\S).*/gm;
      end.lastIndex = i;
      i = end.exec(text) ? end.lastIndex : text.length;
    } else if (lineStart && /^__END__\r?(\n|$)/.test(text.slice(i, i + 9))) return false;
    else if (ch === "#") {
      const eol = text.indexOf("\n", i);
      i = eol < 0 ? text.length : eol;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      stack.push({ kind: "literal", interpolates: ch !== "'", close: ch, depth: 0 });
      i++;
    } else {
      // `puts /re/`, `puts %w[a]`: spaced before and not after, it is an argument, not an operator.
      const before = text[i - 1] ?? "";
      const after = text[i + 1] ?? "";
      const operatorName =
        /[/%`]/.test(after) && (ch === "." ? before !== "." : ch === ":" && !/[\p{L}\p{N}_:?!]/u.test(before));
      const literal = operand || (/\s/.test(before) && /[^\s=]/.test(after));
      const percent = ch === "%" && literal ? matchAt(PERCENT, text, i) : null;
      const heredoc = ch === "<" && literal ? matchAt(HEREDOC, text, i) : null;
      const word = matchAt(WORD, text, i);
      if (operatorName) {
        // An operator's name: `reduce(:/)`, `` 7.send :` ``, `7./(2)`.
        operand = false;
        i += 2;
      } else if (percent && (operand || CLOSERS[percent[2]!] || closesOnLine(percent[2]!))) {
        const open = percent[2]!;
        const close = CLOSERS[open];
        stack.push({
          kind: "literal",
          interpolates: !/[qwis]/.test(percent[1]!),
          close: close ?? open,
          open: close && open,
          depth: 0,
        });
        i += percent[0].length;
      } else if (heredoc && (operand || hasTag(heredoc[3] ?? heredoc[4]!))) {
        heredocs.push({
          kind: "literal",
          interpolates: heredoc[2] !== "'",
          depth: 0,
          heredoc: { tag: heredoc[3] ?? heredoc[4]!, indented: heredoc[1] !== "" },
        });
        operand = false;
        i += heredoc[0].length;
      } else if (ch === "/" && (operand || (literal && closesOnLine("/")))) {
        stack.push({ kind: "literal", interpolates: true, close: "/", depth: 0 });
        i++;
      } else if (
        ch === "?" &&
        (operand ? /\S/.test(after) : literal && /["'`]/.test(after) && /^[\s),.;\]]?$/.test(text[i + 2] ?? ""))
      ) {
        // A character: `?a`, `?"`, `?\n`.
        operand = false;
        i += after === "\\" ? 3 : 2;
      } else if (ch === "$" && /[^\p{L}\p{N}_\s]/u.test(after)) {
        // `$"`, `$'`, `$/`…
        operand = false;
        i += 2;
      } else if (word) {
        const member = /[.:@$]/.test(before);
        i += word[0].length;
        operand = !member && OPERAND_KEYWORDS.has(word[0]);
        // `def /(other)`, ``def `(command)``.
        if (word[0] === "def" && !member) i += matchAt(METHOD_NAME, text, i)?.[0].length ?? 0;
      } else {
        if (ch === "{") frame.depth++;
        else if (ch === "}" && frame.depth-- === 0 && stack.length > 1) stack.pop();
        else if (ch === "}" && frame.depth < 0) frame.depth = 0;
        operand = !/[)\]}]/.test(ch);
        i++;
      }
    }
  }
  return true;
}

/**
 * `"a |"` + `#` → `"a #{|}"`. The braces are a step of their own, so one undo leaves the bare `#`.
 * `}` steps over the one that ends an interpolation, whatever braces the rest of the line has open.
 */
export const rubyInterpolation: Extension = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  const { main, ranges } = state.selection;
  if ((text !== "#" && text !== "}") || state.readOnly || view.compositionStarted) return false;
  if (from !== main.from || to !== main.to || ranges.some((r) => !r.empty)) return false;
  const next = ranges.map((r) => state.sliceDoc(r.head, r.head + 1));
  const carets = ranges.map((r) => r.head);
  if (text === "}") {
    if (next.some((ch) => ch !== "}") || !rubyPlaces(state.sliceDoc(), carets, "interpolation")) return false;
    view.dispatch({
      selection: EditorSelection.create(
        carets.map((at) => EditorSelection.cursor(at + 1)),
        state.selection.mainIndex,
      ),
      scrollIntoView: true,
      userEvent: "input.type",
    });
    return true;
  }
  // `"|{name}"`: the braces are already there.
  if (next.includes("{") || !rubyPlaces(state.sliceDoc(), carets, "interpolates")) return false;
  view.dispatch(state.replaceSelection("#"), { scrollIntoView: true, userEvent: "input.type" });
  view.dispatch(
    view.state.changeByRange((r) => ({
      changes: { from: r.head, insert: "{}" },
      range: EditorSelection.cursor(r.head + 1),
    })),
    { scrollIntoView: true, userEvent: "input.type", annotations: isolateHistory.of("full") },
  );
  return true;
});
