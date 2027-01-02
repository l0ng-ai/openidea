/** The stock Ruby mode, with heredocs and bracketed `%` literals read as Ruby reads them. */
import type { StreamParser, StringStream } from "@codemirror/language";
import { CLOSERS, OPERAND_KEYWORDS } from "./rubyInterpolation";

type Tokenizer<S> = (stream: StringStream, state: S) => string | null;

/** What the stock mode's state holds, as far as this wrapper touches it. */
interface RubyState {
  /** The innermost tokenizer comes last; plain code is the only one at the bottom. */
  tokenize: Tokenizer<RubyState>[];
}

interface Heredoc {
  tag: string;
  indented: boolean;
}

type State = RubyState & {
  heredocs: Heredoc[];
  /** Local variables seen so far, in any scope; replaced, never changed. */
  locals: ReadonlySet<string>;
};

const HEREDOC = /^<<([~-]?)(?:(["'`])(.+?)\2|([\p{L}_][\p{L}\p{N}_]*)(?!::|[(?!\p{L}\p{N}_]))/u;
const PERCENT = /^%([WQrwxqs]?)([([{<])/;
const VALUE_KEYWORDS = new Set(["class", "end", "false", "nil", "self", "true"]);

/**
 * What a `<<` after `before` can be: the start of an `operand`, an operator after a `value`, or
 * either one after a name (`puts <<EOS`, `list <<ITEM`), where only the spacing tells.
 */
function position(before: string): "operand" | "argument" | "value" {
  const code = before.trimEnd();
  const word = /(::|[@$.:]?)([\p{L}\p{N}_]+[?!]?)$/u.exec(code);
  if (!word) return /[)\]}"'`]$/.test(code) ? "value" : "operand";
  const [, prefix, name] = word;
  if (!prefix && OPERAND_KEYWORDS.has(name!)) return "operand";
  if (code === before || /^[@$:]$/.test(prefix!) || /^\d/.test(name!)) return "value";
  return !prefix && VALUE_KEYWORDS.has(name!) ? "value" : "argument";
}

/** The variables `line` assigns or takes as parameters. */
function localsOf(line: string): string[] {
  const names = [...line.matchAll(/([\p{Ll}_][\p{L}\p{N}_]*)\s*(?:[-+*]|\|\|?|&&?)?=(?![=~>])/gu)].map((m) => m[1]!);
  const parameters = /^\s*def\s+[^\s(]+[\s(](.*)/.exec(line)?.[1] ?? /(?:\{|\bdo)\s*\|([^|]*)\|/.exec(line)?.[1] ?? "";
  return names.concat(parameters.match(/[\p{Ll}_][\p{L}\p{N}_]*/gu) ?? []);
}

function heredocAt(stream: StringStream, locals: ReadonlySet<string>): (Heredoc & { length: number }) | null {
  const match = HEREDOC.exec(stream.string.slice(stream.pos));
  const before = stream.string.slice(0, stream.pos);
  const at = match && position(before);
  if (!match || at === "value") return null;
  const tag = match[3] ?? match[4]!;
  if (at === "argument" && match[1] !== "~") {
    // `list <<ITEM` appends to a variable.
    if (locals.has(/(?:^|[^.:\p{L}\p{N}_])([\p{L}\p{N}_]+)$/u.exec(before.trimEnd())?.[1] ?? "")) return null;
    // `list <<item` and `list <<"item"` append; tags are upper-case by convention.
    if (!match[1] && !/^[A-Z][A-Z\d_]*$/.test(tag)) return null;
  }
  return { tag, indented: match[1] !== "", length: match[0].length };
}

const replaceTop = (state: RubyState, tokenizer: Tokenizer<RubyState>) => {
  state.tokenize[state.tokenize.length - 1] = tokenizer;
};

/** The text of a `%` literal, `depth` brackets deep. */
function literal(open: string, style: string, interpolates: boolean, depth = 0): Tokenizer<RubyState> {
  return (stream, state) => {
    let level = depth;
    for (let ch = stream.next(); ch; ch = stream.next()) {
      if (ch === "\\") stream.next();
      else if (interpolates && ch === "#" && stream.eat("{")) {
        replaceTop(state, literal(open, style, interpolates, level));
        state.tokenize.push(interpolation(style));
        return style;
      } else if (interpolates && ch === "#" && stream.match(/^(?:@@?|\$)[\p{L}_]/u, false)) {
        replaceTop(state, literal(open, style, interpolates, level));
        state.tokenize.push(variable);
        return style;
      } else if (ch === open) level++;
      else if (ch === CLOSERS[open] && level-- === 0) {
        state.tokenize.pop();
        return style;
      }
    }
    replaceTop(state, literal(open, style, interpolates, level));
    return style;
  };
}

/** The variable of a `#@name` or `#$name`. */
const variable: Tokenizer<RubyState> = (stream, state) => {
  state.tokenize.pop();
  return state.tokenize[0]!(stream, state);
};

/** The code of a `#{…}`, `depth` braces deep; its `}` belongs to the literal around it. */
function interpolation(style: string, depth = 0): Tokenizer<RubyState> {
  return (stream, state) => {
    const ch = stream.peek();
    if (ch === "}" && depth === 0) {
      stream.next();
      state.tokenize.pop();
      return style;
    }
    if (ch === "{" || ch === "}") replaceTop(state, interpolation(style, depth + (ch === "{" ? 1 : -1)));
    return state.tokenize[0]!(stream, state);
  };
}

export function rubyParser<S>(stock: StreamParser<S>): StreamParser<State> {
  const base = stock as unknown as StreamParser<RubyState>;
  /** Has the stock mode take `length` characters as one token, keeping its own line state. */
  const take = (stream: StringStream, state: State, length: number, style: string) => {
    state.tokenize.push(() => {
      stream.pos += length;
      state.tokenize.pop();
      return style;
    });
    return base.token(stream, state);
  };
  return {
    ...(base as StreamParser<State>),
    startState: (unit) => ({ ...base.startState!(unit), heredocs: [], locals: new Set() }),
    indent: (state, textAfter, cx) => (state.heredocs.length ? null : base.indent!(state, textAfter, cx)),
    token(stream, state) {
      // Bodies start on the line after the operators, one per heredoc.
      const body = state.heredocs[0];
      if (body && stream.sol()) {
        stream.skipToEnd();
        if ((body.indented ? stream.string.trimStart() : stream.string) === body.tag) state.heredocs.shift();
        return "string";
      }
      const locals = stream.sol() ? localsOf(stream.string).filter((name) => !state.locals.has(name)) : [];
      if (locals.length) state.locals = new Set([...state.locals, ...locals]);
      if (state.tokenize.length > 1) return base.token(stream, state);
      // The stock mode would take the `=<<` of `x =<<EOS` or the `*<<` of `*<<~EOS` as one operator.
      const operator = stream.match(/^(?:[|&]*=|[+*-])+(?=<<)/, false) as RegExpMatchArray | null;
      if (operator) return take(stream, state, operator[0].length, "operator");
      // Read by the stock mode as a character, `x ? "a"`, and as a symbol, `{"a":"b"}`.
      const key = /["']/.test(stream.string[stream.pos - 1] ?? "");
      if (stream.match(/^\?(?=\s|$)/, false) || (key && stream.match(/^:(?=["'])/, false)))
        return take(stream, state, 1, "operator");
      if (stream.match("<<", false)) {
        const heredoc = heredocAt(stream, state.locals);
        // Not left to the stock mode, which takes any `<<~name` or `<<-name` that ends a line for a heredoc.
        if (!heredoc) return take(stream, state, 2, "operator");
        state.heredocs.push({ tag: heredoc.tag, indented: heredoc.indented });
        return take(stream, state, heredoc.length, "string");
      }
      const percent = stream.match(PERCENT, false) as RegExpMatchArray | null;
      if (percent) {
        const kind = percent[1]!;
        const style = kind === "s" ? "atom" : kind === "r" ? "string.special" : "string";
        const text = literal(percent[2]!, style, !/[wxqs]/.test(kind));
        // Past the opening bracket only here: the stock mode notes the indentation at the start of a line.
        state.tokenize.push((inner, current) => {
          inner.pos += percent[0].length;
          replaceTop(current, text);
          return text(inner, current);
        });
      }
      return base.token(stream, state);
    },
  };
}
