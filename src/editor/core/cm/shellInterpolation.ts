import { type StreamParser, type StringStream } from "@codemirror/language";
import { tags } from "@lezer/highlight";

/** An unfinished `case` in a command substitution. Its patterns end with a `)` that closes nothing. */
type Case = {
  part: "subject" | "pattern" | "commands";
  /** Nothing of the part has been read yet. */
  start: boolean;
  depth: number;
  outer?: Case;
};

type CodeFrame<S> = {
  kind: "code";
  close: string;
  depth: number;
  base: S;
  parameter: boolean;
  /** A `(( … ))` command, not an expansion. */
  command?: boolean;
  /** The innermost one, replaced rather than changed: copies of the state share it. */
  case?: Case;
  /** The last token was a `\` that joins the next line to this one. */
  continued?: boolean;
};

type Frame<S> = { kind: "string"; quote: string } | CodeFrame<S>;

type Heredoc = { delimiter: string; stripTabs: boolean };

type State<S> = { frames: Frame<S>[]; heredocs: Heredoc[]; identifier: boolean; indentUnit: number };

/** What a command follows on its line. */
const COMMAND_START = /(?:^|[;&|(]|[{!)]\s|(?:^|[\s;&|(])(?:if|elif|then|else|while|until|do|for|time))\s*$/;
/** Parentheses group in an unfinished `[[ … `. */
const IN_CONDITION = /(?:^|[\s;&|(!])\[\[\s(?!.*\s\]\])/;

/** Whether the `((` before `pos` closes with `))`, `null` if not on this line: `((a); (b))` is a subshell in a subshell. */
function closesAsArithmetic(line: string, pos: number): boolean | null {
  let depth = 0;
  for (const { 0: part, index } of line.slice(pos).matchAll(/\\.|'[^']*'|"(?:[^"\\]|\\.)*"|[()]/g)) {
    if (part === "(") depth++;
    else if (part === ")" && --depth < 0) return line[pos + index + 1] === ")";
  }
  return null;
}

/** Whether the `((` at `pos` starts an arithmetic command. */
function isArithmeticCommand(line: string, pos: number): boolean {
  if (!line.startsWith("((", pos)) return false;
  const before = line.slice(0, pos);
  if (!COMMAND_START.test(before) || IN_CONDITION.test(before)) return false;
  return closesAsArithmetic(line, pos + 2) === true;
}

/** Whether a reserved word may follow `before`: `for case in` and `echo time case` have none. */
export function isReservedWordPosition(before: string): boolean {
  let lead = before;
  const keyword = /(?:^|[\s;&|(])(?:if|elif|then|else|while|until|do|time|!|\{)\s+$/;
  for (let match; (match = keyword.exec(lead));) lead = lead.slice(0, match.index + match[0].search(/[a-z!{]/));
  return /(?:^|[;&|(]|\(\)\s)\s*$/.test(lead);
}

/** Follow the `case` commands of `frame`. Whether that took a token off `stream`. */
function readCase<S>(stream: StringStream, frame: CodeFrame<S>): boolean {
  if (stream.match(/^\s/, false)) return false;
  const current = frame.case?.depth === frame.depth ? frame.case : undefined;
  const start = current?.start;
  const continued = frame.continued;
  frame.continued = stream.match(/^\\$/, false) !== null;
  if (frame.continued) return false;
  if (current) frame.case = { ...current, start: false };
  if (current?.part === "subject") {
    if (!start && /(?:^|\s)$/.test(stream.string.slice(0, stream.pos)) && stream.match(/^in(?![\w-])/, false))
      frame.case = { ...current, part: "pattern", start: true };
    return false;
  }
  if (current?.part === "pattern" && !(start && stream.match(/^esac(?![\w-])/, false))) {
    if (!stream.eat(")")) {
      // The stock mode would take the `)` of `*$)` with the `$`.
      return !!((start && stream.eat("(")) || stream.match(/^\$(?=[\s|)])/));
    }
    frame.case = { ...current, part: "commands", start: true };
    return true;
  }
  if (current && stream.match(/^;(?:;&?|[&|])/)) {
    frame.case = { ...current, part: "pattern", start: true };
    return true;
  }
  // The stock mode reads a separator and the word after it as one token.
  if (stream.match(/^[;&|](?=(?:case|esac)(?![\w-]))/)) return true;
  const word = stream.match(/^(?:case(?=\s)|esac(?![\w-]))/, false) as RegExpMatchArray | null;
  if (!word) return false;
  if (!start && (continued || !isReservedWordPosition(stream.string.slice(0, stream.pos)))) return false;
  if (word[0] === "case") frame.case = { part: "subject", start: true, depth: frame.depth, outer: frame.case };
  // Another `esac` may follow without a separator.
  else if (current) frame.case = current.outer && { ...current.outer, start: true };
  return false;
}

/** The start of an array element with its subscript still open, but no `$( … ` open in it. */
const OPEN_SUBSCRIPT =
  /(?:^|[\s;&|(])(?:[A-Za-z_]\w*\[|\[(?!\s))(?:[^[\]'"`$]|\$\((?!\()[^()]*\)|\$(?!\((?!\())|'[^']*'|"[^"]*"|\[[^[\]]*\])*$/;

/** An assignment before a command, or an element in an array literal: `x=1`, `[2]=y`. */
const ASSIGNMENT =
  /(?:^|[\s;&|(])(?:[A-Za-z_]\w*(?:\[[^\]]*\])?|\[[^\]]*\])\+?=(?:[^\s;&|()'"`\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*"|`[^`]*`|\$\((?:[^()]|\([^()]*\))*\))*(?=\s)/g;

/** `before` without the assignments it ends with. */
function dropAssignments(before: string): string {
  let start = 0;
  let end = -1;
  for (const { 0: part, index } of before.matchAll(ASSIGNMENT)) {
    if (end < 0 || before.slice(end, index).trim()) start = index + part.search(/[\w[]/);
    end = index + part.length;
  }
  return end < 0 || before.slice(end).trim() ? before : before.slice(0, start);
}

/** Whether `pos` is in the subscript of an array element that is assigned to: `flags[1<<2]=x`, `flags=([1<<2]=x)`. */
function isInSubscript(line: string, pos: number): boolean {
  const before = line.slice(0, pos);
  const element = OPEN_SUBSCRIPT.exec(before);
  if (!element || !/\]\+?=/.test(line.slice(pos))) return false;
  const start = element.index + element[0].search(/[\w[]/);
  const lead = dropAssignments(before.slice(0, start));
  // An array literal may have its elements on lines of their own.
  if (line[start] === "[") return /^\s*$|\w\+?=\([^()]*$/.test(lead);
  return COMMAND_START.test(lead) && !IN_CONDITION.test(lead);
}

/** Keep shell expansions out of the enclosing string's token. */
export function shellInterpolation<S>(base: StreamParser<S>): StreamParser<State<S>> {
  const fresh = (unit: number) => base.startState!(unit);
  const copy = (state: S): S => {
    if (base.copyState) return base.copyState(state);
    const result = { ...state };
    for (const key in result) {
      if (Array.isArray(result[key])) result[key] = result[key].slice() as S[typeof key];
    }
    return result;
  };
  return {
    name: base.name,
    languageData: base.languageData,
    tokenTable: { ...base.tokenTable, templateDelimiter: tags.special(tags.brace) },
    startState: (unit) => ({
      frames: [{ kind: "code", close: "", depth: 0, base: fresh(unit), parameter: false }],
      heredocs: [],
      identifier: false,
      indentUnit: unit,
    }),
    copyState: (state) => ({
      ...state,
      frames: state.frames.map((frame) =>
        frame.kind === "code" ? { ...frame, base: copy(frame.base) } : { ...frame },
      ),
      heredocs: state.heredocs.slice(),
    }),
    token(stream, state) {
      // Bodies start on the line after the operator, one per pending heredoc. The stock mode only ends a body on an
      // exact delimiter line, so a `<<-` body whose delimiter is tab-indented would never end.
      const heredoc = state.heredocs[0];
      if (heredoc && stream.sol()) {
        stream.skipToEnd();
        const line = heredoc.stripTabs ? stream.string.replace(/^\t+/, "") : stream.string;
        if (line === heredoc.delimiter) state.heredocs.shift();
        return "string.special";
      }
      // CodeMirror stops reading a very long line, perhaps before the `))`.
      const unclosed = stream.sol() ? state.frames.findIndex((item) => item.kind === "code" && item.command) : -1;
      if (unclosed > 0) state.frames.length = unclosed;
      const frame = state.frames[state.frames.length - 1]!;
      if (state.identifier) {
        state.identifier = false;
        stream.match(/^(?:[A-Za-z_][\w]*|[0-9@*#?$!_-])/);
        return "variableName";
      }
      const expansion = () => {
        const match = stream.match(/^\$(\(\(|\(|\{)/);
        if (match) {
          let open = (match as RegExpMatchArray)[1]!;
          if (open === "((" && closesAsArithmetic(stream.string, stream.pos) === false) {
            // `$((a) | b)`: a subshell in a command substitution.
            open = "(";
            stream.backUp(1);
          }
          state.frames.push({
            kind: "code",
            close: open === "{" ? "}" : open === "((" ? "))" : ")",
            depth: 0,
            base: fresh(state.indentUnit),
            // `${ command; }` and `${| command; }` run a command.
            parameter: open === "{" && !/^(?:[\s|]|$)/.test(stream.string.slice(stream.pos)),
          });
          return true;
        }
        if (stream.match(/^\$(?=[A-Za-z_0-9@*#?$!_-])/)) {
          state.identifier = true;
          return true;
        }
        return false;
      };
      if (frame.kind === "string") {
        if (frame.quote === '"' && expansion()) return "templateDelimiter";
        if (frame.quote === '"' && stream.eat("`")) {
          state.frames.push({ kind: "code", close: "`", depth: 0, base: fresh(state.indentUnit), parameter: false });
          return "templateDelimiter";
        }
        while (!stream.eol()) {
          const ch = stream.next();
          if (ch === frame.quote) {
            state.frames.pop();
            break;
          }
          if (ch === "\\" && frame.quote !== "'") {
            stream.next();
            continue;
          }
          if (
            frame.quote === '"' &&
            (stream.peek() === "`" || /^\$(?:[({A-Za-z_0-9@*#?$!_-])/.test(stream.string.slice(stream.pos)))
          )
            break;
        }
        return "string";
      }
      // Let the stock mode retain ownership of comments.
      const position = stream.pos;
      const style = base.token(stream, copy(frame.base));
      stream.pos = position;
      // The stock mode takes the `#` in `a#b` for a comment too, and the `)` of a pattern with it.
      if (style === "comment" && frame.case && /[^\s;&|()]$/.test(stream.string.slice(0, position))) {
        stream.next();
        return null;
      }
      if (style === "comment" && !frame.parameter && frame.close !== "))") return base.token(stream, frame.base);
      if (frame.close === ")" && readCase(stream, frame)) return null;
      if (stream.match(/^<<(?!<)/, false) && isInSubscript(stream.string, stream.pos)) {
        stream.match("<<");
        return "operator";
      }
      // `<<` is a shift inside arithmetic (`${x:1<<2}` too), and `<<<` is a here-string.
      const operator =
        frame.close !== "))" &&
        !frame.parameter &&
        (stream.match(/^<<(?!<)(-?)[ \t]*((?:[^\s|&;()<>'"\\]|\\.|'[^']*'|"[^"]*")*)/) as RegExpMatchArray | null);
      if (operator) {
        const delimiter = operator[2]!.replace(
          /\\(.)|'([^']*)'|"([^"]*)"/g,
          (_, escaped?: string, single?: string, double?: string) => escaped ?? single ?? double ?? "",
        );
        if (delimiter) state.heredocs.push({ delimiter, stripTabs: operator[1] === "-" });
        return "string.special";
      }
      if (frame.close && frame.depth === 0 && stream.match(frame.close)) {
        state.frames.pop();
        return frame.command ? null : "templateDelimiter";
      }
      if (expansion()) return "templateDelimiter";
      if (frame.close !== "))" && !frame.parameter && isArithmeticCommand(stream.string, stream.pos)) {
        stream.match("((");
        const base = fresh(state.indentUnit);
        state.frames.push({ kind: "code", close: "))", depth: 0, base, parameter: false, command: true });
        return null;
      }
      if (stream.match(/^["']/)) {
        state.frames.push({ kind: "string", quote: stream.current() });
        return "string";
      }
      if (stream.eat("`")) {
        state.frames.push({ kind: "code", close: "`", depth: 0, base: fresh(state.indentUnit), parameter: false });
        return "templateDelimiter";
      }
      if (frame.close && frame.close !== "`") {
        const opening = frame.close === "}" ? "{" : "(";
        if (stream.eat(opening)) {
          frame.depth++;
          return "punctuation";
        }
        if (frame.depth > 0 && stream.eat(frame.close[0]!)) {
          frame.depth--;
          while (frame.case && frame.case.depth > frame.depth) frame.case = frame.case.outer;
          return "punctuation";
        }
      }
      if (frame.close === "))" || frame.parameter) {
        if (stream.match(/^\d+/)) return "number";
        if (stream.match(/^[A-Za-z_]\w*/)) return "variableName";
        if (stream.eat("/") || stream.match(/^[#+*%=!:?~^&|<>-]+/)) return "operator";
      }
      return base.token(stream, frame.base);
    },
  };
}
