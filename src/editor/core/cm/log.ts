import { StreamLanguage, type StreamParser } from "@codemirror/language";
import { headerLevel, LEVELS } from "@/platform/logLevels";
import { logWarning } from "./highlight";

// Upper case anywhere; any case only where a level is unmistakable: `[warn]`, `<Info>`, `level=error`.
const LEVEL_UPPER = new RegExp(`^(?:${LEVELS})\\b`);
const LEVEL_MARKED = new RegExp(`^(?:${LEVELS})(?=[\\]>])`, "i");
const LEVEL_KEY = /^(?:level|lvl|severity)=/i;
const LEVEL_VALUE = new RegExp(`^(?:${LEVELS})\\b`, "i");

const TIMESTAMP = [
  /^\d{4}[-/]\d\d[-/]\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d(?::?\d\d)?)?)?/,
  /^\d\d:\d\d:\d\d(?:[.,]\d+)?/,
  /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d{1,2} \d\d:\d\d:\d\d/,
];

const EXCEPTION = /^[\w$]+(?:\.[\w$]+)*(?:Exception|Error)\b/;
const FRAME = /^\s+(?:at\s|\.\.\. \d+ (?:more|common frames omitted))/;
const SOURCE_LOC = /^[\w./-]+\.(?:go|rs|py|java|kt|ts|tsx|js|c|cc|cpp|h|hpp|rb|cs|php):\d+\b/;
const KV_KEY = /^[a-zA-Z_][\w.-]*=/;
const QUOTED_STR = /^"(?:[^"\\]|\\.)*"/;
/** A quoted key and, for a level field, where its value starts: `"level":"error"`, `"log.level": "warn"`. */
const JSON_KEY = /^"(?:[^"\\]|\\.)*"(?=\s*:)/;
const JSON_LEVEL = new RegExp(`^"(?:[^"\\\\]*[^\\w"\\\\])?(?:level|lvl|severity)"\\s*:\\s*(?="(?:${LEVELS})")`, "i");
const BOOL_LITERAL = /^(?:true|false|null)\b/;

/** `levelAt`: where a known logger or a JSON level field put this line's level, -1 without one. */
type State = { keyLevel: boolean; levelAt: number };

/** Level word → the highlight tag whose colour carries its severity in every scheme. */
function levelToken(word: string): string {
  switch (word.toUpperCase()) {
    case "FATAL":
    case "CRITICAL":
    case "SEVERE":
    case "EMERG":
    case "EMERGENCY":
    case "ALERT":
    case "ERROR":
    case "ERR":
    case "FAIL":
    case "CRIT":
    case "FTL":
      return "invalid";
    case "WARN":
    case "WARNING":
    case "WRN":
    case "NOTICE":
      return "logWarning";
    case "INFO":
    case "INF":
      return "string";
    default:
      return "comment";
  }
}

/** Whether a string starting at `pos` can be a JSON key: it opens its line or follows `{` or `,`. */
function atJsonKey(text: string, pos: number): boolean {
  let i = pos - 1;
  while (i >= 0 && /\s/.test(text[i]!)) i--;
  return i < 0 || text[i] === "{" || text[i] === ",";
}

const parser: StreamParser<State> = {
  name: "log",
  tokenTable: { logWarning },
  startState: () => ({ keyLevel: false, levelAt: -1 }),
  copyState: ({ keyLevel, levelAt }) => ({ keyLevel, levelAt }),
  token(stream, state) {
    if (stream.sol() && FRAME.test(stream.string)) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.sol()) state.levelAt = headerLevel(stream.string)?.at ?? -1;
    if (stream.eatSpace()) return null;
    if (stream.pos === state.levelAt) {
      stream.match(/^"?[A-Za-z]+"?/);
      return levelToken(stream.current().replaceAll('"', ""));
    }
    if (state.keyLevel) {
      state.keyLevel = false;
      const m = stream.match(LEVEL_VALUE) as RegExpMatchArray | null;
      if (m) return levelToken(m[0]);
    }
    if (stream.peek() === '"' && atJsonKey(stream.string, stream.pos)) {
      const level = stream.match(JSON_LEVEL, false) as RegExpMatchArray | null;
      if (level) state.levelAt = stream.pos + level[0].length;
      if (stream.match(JSON_KEY)) return "propertyName";
    }
    if (stream.match(QUOTED_STR)) return "attributeValue";
    if (stream.match(LEVEL_KEY)) {
      state.keyLevel = true;
      return "propertyName";
    }
    const before = stream.start === 0 ? "" : stream.string[stream.start - 1]!;
    const wordStart = !/[\w$.-]/.test(before);
    if (wordStart) {
      if (stream.match(KV_KEY)) return "propertyName";
      for (const re of TIMESTAMP) if (stream.match(re)) return "number";
      const level = (stream.match(LEVEL_UPPER) || (/[[<]/.test(before) && stream.match(LEVEL_MARKED))) as
        | RegExpMatchArray
        | boolean
        | null;
      if (level) return levelToken(stream.current());
      if (stream.match(SOURCE_LOC)) return "labelName";
      if (stream.match(BOOL_LITERAL)) return "bool";
      if (stream.match(EXCEPTION)) return "typeName";
      if (stream.match(/^https?:\/\/[^\s"'<>)\]]+/)) return "link";
    }
    if (stream.match(/^[\w$]+/)) return null;
    stream.next();
    return null;
  },
};

export const logLanguage = StreamLanguage.define(parser);
