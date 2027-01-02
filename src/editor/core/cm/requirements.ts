/**
 * Pip requirements files (`requirements.txt`, `requirements-dev.txt`, `requirements/*.txt`):
 * comments, option lines and their values, package requirements with extras and versions,
 * environment markers, URLs and local paths, and line continuations.
 */
import { StreamLanguage, type StreamParser, type StringStream } from "@codemirror/language";

type OptionKind = "link" | "string" | "flag";
type OptionalValueKind = "link" | "string";
type Phase = "start" | "afterPackage" | "extras" | "specifier" | "version" | "directUrl" | "marker";

export interface RequirementsState {
  /** The previous line ended in a continuation backslash, so this line keeps the logical line's phase. */
  continuing: boolean;
  phase: Phase;
  /** The option before a possible `=`, whose value follows next. */
  optionKind: OptionalValueKind | null;
  optionExpect: OptionalValueKind | null;
}

const QUOTED = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/;
const URL = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|file:|(?:git|hg|svn|bzr)@)[^\s]+/;
const LOCAL_PATH = /^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/])[^\s]*|^[^\s]*[\\/][^\s]*/;
const ARCHIVE = /\.(?:whl|zip|tar\.gz|tgz|tar\.bz2|tbz2?|tar\.xz|txz|tar\.lz|tlz)(?:$|[?#])/i;
const PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]*/;
const SPECIFIER = /^(?:===|==|~=|!=|<=|>=|<|>)/;
const VERSION = /^[A-Za-z0-9*][A-Za-z0-9*+!_.-]*/;
const MARKER_WORD = /^[A-Za-z_][A-Za-z0-9_.]*/;
const MARKER_NUMBER = /^\d+(?:\.\d+)*/;
const LONG_OPTION = /^--([A-Za-z][A-Za-z0-9-]*)/;
const SHORT_OPTION = /^-([A-Za-z])/;

const LINK_OPTIONS = new Set([
  "--requirement",
  "--constraint",
  "--editable",
  "--index-url",
  "--extra-index-url",
  "--find-links",
]);
const FLAG_OPTIONS = new Set([
  "--pre",
  "--no-deps",
  "--require-hashes",
  "--no-cache-dir",
  "--disable-pip-version-check",
  "--no-index",
  "--no-build-isolation",
  "--use-pep517",
  "--no-use-pep517",
  "--ignore-installed",
  "--force-reinstall",
  "--upgrade",
  "--user",
  "--prefer-binary",
  "--break-system-packages",
  "--isolated",
  "--no-color",
  "--quiet",
  "--verbose",
  "--no-input",
  "--dry-run",
  "--no-clean",
  "--no-compile",
  "--no-warn-script-location",
  "--no-warn-conflicts",
  "--check-build-dependencies",
  "--no-python-version-warning",
]);
const SHORT_LINK_OPTIONS = new Set(["r", "c", "e", "i", "f"]);
const SHORT_VALUE_OPTIONS = new Set(["C"]);
const MARKER_KEYWORDS = new Set(["and", "or", "not", "in"]);

function resetPhase(state: RequirementsState) {
  state.phase = "start";
  state.optionKind = null;
  state.optionExpect = null;
}

/** Advances past a token, leaving a final backslash on the line for continuation highlighting. */
function consume(stream: StringStream, length: number): string {
  const remaining = stream.string.length - stream.pos;
  const size = length === remaining && length > 0 && stream.string.endsWith("\\") ? length - 1 : length;
  const text = stream.string.slice(stream.pos, stream.pos + size);
  stream.pos += size;
  return text;
}

function matchToken(stream: StringStream, pattern: RegExp): string | null {
  const match = pattern.exec(stream.string.slice(stream.pos));
  return match?.[0] ? consume(stream, match[0].length) : null;
}

function matchOption(stream: StringStream): OptionKind | null {
  const rest = stream.string.slice(stream.pos);
  if (rest.startsWith("--")) {
    const long = LONG_OPTION.exec(rest);
    if (!long) return null;
    stream.pos += long[0].length;
    const option = `--${long[1]!}`;
    if (LINK_OPTIONS.has(option)) return "link";
    return FLAG_OPTIONS.has(option) ? "flag" : "string";
  }
  const short = SHORT_OPTION.exec(rest);
  if (!short) return null;
  stream.pos += short[0].length;
  if (SHORT_LINK_OPTIONS.has(short[1]!)) return "link";
  return SHORT_VALUE_OPTIONS.has(short[1]!) ? "string" : "flag";
}

function matchOptionValue(stream: StringStream): boolean {
  const rest = stream.string.slice(stream.pos);
  const quoted = QUOTED.exec(rest);
  if (quoted) {
    consume(stream, quoted[0].length);
    return true;
  }
  const token = /^[^\s]+/.exec(rest)?.[0];
  if (!token) return false;
  consume(stream, token.length);
  return true;
}

function matchUrlOrPath(stream: StringStream): boolean {
  const rest = stream.string.slice(stream.pos);
  for (const pattern of [URL, LOCAL_PATH]) {
    const match = pattern.exec(rest);
    if (match?.[0]) {
      consume(stream, match[0].length);
      return true;
    }
  }
  const token = /^[^\s]+/.exec(rest)?.[0];
  if (token && !/[=<>~!;@]/.test(token) && !token.includes("[") && !token.includes("]") && ARCHIVE.test(token)) {
    consume(stream, token.length);
    return true;
  }
  return false;
}

function markerToken(stream: StringStream): string | null {
  if (matchToken(stream, QUOTED)) return "string";
  if (matchToken(stream, SPECIFIER)) return "operator";
  const word = matchToken(stream, MARKER_WORD);
  if (word) return MARKER_KEYWORDS.has(word.toLowerCase()) ? "keyword" : "propertyName";
  if (matchToken(stream, MARKER_NUMBER)) return "number";
  if (stream.peek() === "(" || stream.peek() === ")" || stream.peek() === ",") {
    stream.next();
    return "punctuation";
  }
  return null;
}

export const requirementsParser: StreamParser<RequirementsState> = {
  name: "requirements",
  startState: () => ({ continuing: false, phase: "start", optionKind: null, optionExpect: null }),
  copyState: (state) => ({ ...state }),
  blankLine(state) {
    state.continuing = false;
    resetPhase(state);
  },
  token(stream, state) {
    if (stream.sol()) {
      const continuing = state.continuing;
      state.continuing = false;
      if (!continuing) resetPhase(state);
      if (!stream.string.trim()) {
        resetPhase(state);
        stream.skipToEnd();
        return null;
      }
    }
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#" && (stream.pos === 0 || /\s/.test(stream.string[stream.pos - 1]!))) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.peek() === "\\" && stream.pos === stream.string.length - 1) {
      stream.next();
      state.continuing = true;
      return "escape";
    }
    if (stream.peek() === "=" && state.optionKind) {
      stream.next();
      state.optionExpect = state.optionKind;
      state.optionKind = null;
      return "operator";
    }
    if (stream.peek() === "-") {
      const kind = matchOption(stream);
      if (kind) {
        state.optionKind = kind === "flag" ? null : kind;
        state.optionExpect = kind === "flag" ? null : kind;
        return "keyword";
      }
    }
    if (state.optionExpect) {
      const kind = state.optionExpect;
      state.optionExpect = null;
      state.optionKind = null;
      if (matchOptionValue(stream)) return kind;
    }
    if (state.phase === "marker") {
      const token = markerToken(stream);
      if (token) return token;
    }
    if (state.phase === "extras") {
      if (matchToken(stream, PACKAGE)) return "attributeName";
      if (stream.peek() === "]") {
        stream.next();
        state.phase = "specifier";
        return "punctuation";
      }
      if (stream.peek() === ",") {
        stream.next();
        return "punctuation";
      }
    }
    if (state.phase === "directUrl") {
      if (matchUrlOrPath(stream) || matchToken(stream, QUOTED)) {
        state.phase = "marker";
        return "link";
      }
    }
    if (stream.peek() === ";") {
      stream.next();
      state.phase = "marker";
      return "punctuation";
    }
    if (stream.peek() === "[") {
      if (state.phase === "afterPackage" || state.phase === "specifier") {
        stream.next();
        state.phase = "extras";
        return "punctuation";
      }
    }
    if (stream.peek() === "@") {
      if (state.phase === "afterPackage" || state.phase === "specifier") {
        stream.next();
        state.phase = "directUrl";
        return "operator";
      }
    }
    if (stream.peek() === ",") {
      if (state.phase === "specifier" || state.phase === "version") {
        stream.next();
        state.phase = "specifier";
        return "punctuation";
      }
    }
    if (stream.peek() === "(" || stream.peek() === ")") {
      stream.next();
      return "punctuation";
    }
    if (state.phase === "version") {
      const version = matchToken(stream, VERSION);
      if (version) {
        state.phase = "specifier";
        return "number";
      }
    }
    if (state.phase === "afterPackage" || state.phase === "specifier" || state.phase === "version") {
      if (matchToken(stream, SPECIFIER)) {
        state.phase = "version";
        return "operator";
      }
    }
    if (state.phase === "start") {
      if (matchUrlOrPath(stream)) {
        state.phase = "marker";
        return "link";
      }
      if (stream.match(/^\$\{[^}\s]+\}/)) {
        state.phase = "afterPackage";
        return "variableName";
      }
      if (matchToken(stream, PACKAGE)) {
        state.phase = "afterPackage";
        return "variableName";
      }
    }
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "#" } },
};

export const requirementsLanguage = StreamLanguage.define(requirementsParser);
