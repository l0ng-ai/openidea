import { type StreamParser, type StringStream } from "@codemirror/language";

/** A quote-like operator; `close` is null between the two parts of `s{…} {…}`. */
type Quote = { open: string; close: string | null; depth: number; parts: number; style: string; modifiers: boolean };

/** The stock mode is between tokens when `tokenize` is its initial one and no `chain` is pending. */
type Stock = { tokenize?: unknown; chain?: unknown };

type State = {
  base: Stock;
  pod: boolean;
  quote: Quote | null;
  heredocs: { tag: string; indented: boolean }[];
  /** The last token leaves an operand to come, so `/` starts a match instead of dividing. */
  operand: boolean;
  /** The last token can be assigned to, so `=name` on the next line is not POD. */
  target: boolean;
  /** The last token is `sub`, `->` or `::`, so a word after it is a name. */
  name: boolean;
};

const PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
// Perl also takes `;`, `=` and closing brackets; after `s`, `y` or `q` those are a hash key or unfinished code.
const DELIMITER = /^[([{</|!#,'"`~^%@$&*+\-.:?]/;

const BEFORE_OPERAND =
  /^(?:.*[([{,;=!&|?:~]|=>|\.\.\.?|if|unless|while|until|and|or|xor|not|return|split|grep|map|push|join|print|die|when)$/;

function openPart(stream: StringStream, quote: Quote): boolean {
  const match = stream.match(DELIMITER) as RegExpMatchArray | null;
  if (!match) return false;
  quote.open = match[0];
  quote.close = PAIRS[match[0]] ?? match[0];
  quote.depth = 0;
  return true;
}

/** Reads to the end of the line or of the operator; false once the operator is complete. */
function readQuote(stream: StringStream, quote: Quote): boolean {
  let ch: string | void;
  while ((ch = stream.next())) {
    if (ch === "\\") stream.next();
    else if (ch === quote.close) {
      if (quote.depth-- > 0) continue;
      if (--quote.parts === 0) {
        if (quote.modifiers) stream.match(/^[msixpodualngcer]+/);
        return false;
      }
      if (quote.open !== quote.close) {
        quote.close = null;
        return true;
      }
      quote.depth = 0;
    } else if (ch === quote.open) quote.depth++;
  }
  return true;
}

/** POD blocks, heredocs and quote-like operators (`q{…}`, `s|…|…|`) for the stock Perl mode. */
export function perlParser(stock: StreamParser<unknown>): StreamParser<State> {
  const base = stock as StreamParser<Stock>;
  const topLevel = base.startState!(0).tokenize;

  function token(stream: StringStream, state: State): string | null {
    const heredoc = state.heredocs[0];
    if (heredoc && stream.sol()) {
      stream.skipToEnd();
      const line = heredoc.indented ? stream.string.trimStart() : stream.string;
      if (line === heredoc.tag) state.heredocs.shift();
      return "string";
    }
    if (state.pod) {
      if (stream.match(/^=cut(?![A-Za-z])/)) state.pod = false;
      stream.skipToEnd();
      return "comment";
    }
    const quote = state.quote;
    if (quote) {
      if (quote.close === null) {
        if (stream.eatSpace()) return null;
        if (stream.peek() === "#" && (stream.sol() || /\s/.test(stream.string[stream.pos - 1]!))) {
          stream.skipToEnd();
          return "comment";
        }
        if (!openPart(stream, quote)) state.quote = null;
      }
      if (state.quote) {
        if (!readQuote(stream, quote)) state.quote = null;
        return quote.style;
      }
    }
    if (state.base.tokenize !== topLevel || state.base.chain) return base.token(stream, state.base);
    if (stream.sol() && !state.target && stream.match(/^=[A-Za-z]/)) {
      // Parsing can start inside a long POD block, so a lone `=cut` does not open one as it does in Perl.
      state.pod = !/^=cut(?![A-Za-z])/.test(stream.string);
      stream.skipToEnd();
      return "comment";
    }
    if (stream.sol() && stream.match(/^format(?:\s+[\w:]+)?\s*=\s*$/)) {
      state.heredocs.push({ tag: ".", indented: false });
      return "keyword";
    }
    const opener = stream.match(/^<<(~?)(?:"([^"]+)"|'([^']+)'|([A-Za-z_]\w*))/) as RegExpMatchArray | null;
    if (opener) {
      state.heredocs.push({ tag: (opener[2] ?? opener[3] ?? opener[4])!, indented: opener[1] === "~" });
      return "string";
    }
    const start = stream.pos;
    if (state.operand && stream.eat("/")) {
      const match: Quote = { open: "/", close: "/", depth: 0, parts: 1, style: "string.special", modifiers: true };
      if (readQuote(stream, match)) state.quote = match;
      return match.style;
    }
    const operator = stream.match(/^(?:q[qwrx]?|m|s|tr|y)(?!\w)/) as RegExpMatchArray | null;
    if (operator) {
      const name = operator[0];
      const before = stream.string.slice(0, start);
      // Besides names: `$$s`, `$#s`, the escape `\s` and the file test `-s`.
      if (state.name || /\$#?$/.test(before) || (name === "s" && /(?:\\|(?:^|[^-])-)$/.test(before))) return "meta";
      const next: Quote = {
        open: "",
        close: null,
        depth: 0,
        parts: /^(?:s|tr|y)$/.test(name) ? 2 : 1,
        style: name === "q" || name === "qq" ? "string" : name === "qw" ? "bracket" : "string.special",
        modifiers: !/^q[qwx]?$/.test(name),
      };
      // After a space, `#` starts a comment.
      const spaced = stream.eatSpace();
      if (!(spaced && stream.peek() === "#") && openPart(stream, next)) {
        if (readQuote(stream, next)) state.quote = next;
        return next.style;
      }
      stream.pos = start;
    }
    return base.token(stream, state.base);
  }

  return {
    name: base.name,
    languageData: base.languageData,
    startState: (unit) => ({
      base: base.startState!(unit),
      pod: false,
      quote: null,
      heredocs: [],
      operand: true,
      target: false,
      name: false,
    }),
    copyState: (state) => ({
      ...state,
      base: { ...state.base },
      quote: state.quote && { ...state.quote },
      heredocs: state.heredocs.slice(),
    }),
    token(stream, state) {
      const style = token(stream, state);
      const text = stream.current().trim();
      if (text && style !== "comment") {
        const code = !style || style === "operator" || style === "keyword";
        state.operand = code && !state.name && !/^[$@%]/.test(text) && BEFORE_OPERAND.test(text);
        state.target =
          style === "variable" ||
          (style === "builtin" && /^[$@%]/.test(text)) ||
          (!style && /(?:[)\]]|(?:[$@]\w+|->|[\]}])\{[^{}]*\})$/.test(stream.string.slice(0, stream.pos)));
        state.name = /^(?:sub|method|.*->|.*::)$/.test(text);
      }
      return style;
    },
  };
}
