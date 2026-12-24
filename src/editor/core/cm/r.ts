import type { StreamParser } from "@codemirror/language";
import { r } from "@codemirror/legacy-modes/mode/r";

/** The legacy state with the one field read here, plus what ends the current raw string (`)--"`). */
interface State {
  tokenize: unknown;
  rawEnd: string | null;
}

const legacy = r as StreamParser<State>;
const start = (indentUnit: number): State => ({ ...legacy.startState!(indentUnit), rawEnd: null });

/** The legacy tokenizer outside strings. */
const code = start(2).tokenize;

const CLOSING: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** The legacy R mode with raw strings: `r"(…)"`, `R'[…]'`, `r"---{…}---"` (R 4.0). */
export const rParser: StreamParser<State> = {
  ...legacy,
  startState: start,
  token(stream, state) {
    if (state.rawEnd === null) {
      const open = state.tokenize === code && stream.match(/^[rR](["'])(-*)([([{])/, false);
      const style = legacy.token(stream, state);
      if (!open) return style;
      // The legacy mode took the `r` for a name.
      const [prefix, quote, dashes, bracket] = open as RegExpMatchArray;
      stream.pos = stream.start + prefix.length;
      state.rawEnd = CLOSING[bracket!]! + dashes + quote;
    }
    const end = stream.string.indexOf(state.rawEnd, stream.pos);
    if (end < 0) stream.skipToEnd();
    else {
      stream.pos = end + state.rawEnd.length;
      state.rawEnd = null;
    }
    return "string";
  },
  indent: (state, textAfter, context) => (state.rawEnd === null ? legacy.indent!(state, textAfter, context) : 0),
};
