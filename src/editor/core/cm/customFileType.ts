/**
 * Highlighting of a user-defined file type (Settings › Editor › File Types): its comments and
 * four keyword groups, plus quoted strings and numbers as IntelliJ's custom file types have.
 */
import { LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { customFileTypes, isCustomFileType, type CustomFileType } from "@/platform/customFileTypes";

const WORD = /[\p{L}\p{M}\p{N}_$]/u;
const LETTER = /[\p{L}\p{M}\p{N}]/u;
const NUMBER = /^(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\p{L}\p{M}\p{N}_$])/u;

/** The character ending at / starting at `pos`, a surrogate pair as one. */
const before = (line: string, pos: number) =>
  /[\uDC00-\uDFFF]/.test(line[pos - 1] ?? "") ? line.slice(pos - 2, pos) : (line[pos - 1] ?? "");
const after = (line: string, pos: number) => String.fromCodePoint(line.codePointAt(pos) ?? 0);

/** `word`, found at `pos`, is not a part of a longer word where its first or last character is in `edge`. */
function standsAlone(line: string, pos: number, word: string, edge: RegExp): boolean {
  const end = pos + word.length;
  return !(
    (edge.test(after(word, 0)) && WORD.test(before(line, pos))) ||
    (edge.test(before(word, word.length)) && end < line.length && WORD.test(after(line, end)))
  );
}

/** Lower-cased one UTF-16 unit at a time, so positions stay those of the text. */
const fold = (s: string) => s.replace(/[^]/g, (c) => (c.toLowerCase().length === 1 ? c.toLowerCase() : c));

interface State {
  /** Inside a block comment. */
  block: boolean;
}

export function customFileTypeParser(type: CustomFileType): StreamParser<State> {
  const { lineComment, blockCommentStart: open, blockCommentEnd: close } = type;
  const normalize = type.ignoreCase ? fold : (s: string) => s;
  // Longest first: `end if` before `end`. The first group listing a word has it.
  const byFirst = new Map<string, Array<{ word: string; token: string }>>();
  type.keywords.forEach((words, group) => {
    for (const keyword of words) {
      const word = normalize(keyword);
      const list = byFirst.get(word[0]!) ?? [];
      if (!list.some((k) => k.word === word)) list.push({ word, token: `customKeyword${group + 1}` });
      byFirst.set(word[0]!, list);
    }
  });
  for (const list of byFirst.values()) list.sort((a, b) => b.word.length - a.word.length);
  const hasBlock = !!open && !!close;
  // `REM` starts a comment as a word only, `$` anywhere.
  const delimiterAt = (line: string, pos: number, delimiter: string) =>
    line.startsWith(delimiter, pos) && standsAlone(line, pos, delimiter, LETTER);
  const inWords = ["_", "$"].filter((c) => !lineComment.startsWith(c) && !(hasBlock && open.startsWith(c)));
  const wordRun = new RegExp(`^[\\p{L}\\p{M}\\p{N}${inWords.join("")}]+`, "u");
  // `--[[` opens a block comment where `--` starts a line comment.
  const blockFirst = hasBlock && open.length >= lineComment.length;
  let folded = { line: "", text: "" };

  return {
    name: "custom",
    startState: () => ({ block: false }),
    copyState: (s) => ({ ...s }),
    token(stream, state) {
      const line = stream.string;
      const endBlock = () => {
        const end = line.indexOf(close, stream.pos);
        state.block = end < 0;
        if (end < 0) stream.skipToEnd();
        else stream.pos = end + close.length;
        return "comment";
      };
      if (state.block) return endBlock();
      if (stream.eatSpace()) return null;
      const pos = stream.pos;
      const startsBlock = hasBlock && delimiterAt(line, pos, open);
      if (startsBlock && blockFirst) {
        stream.pos += open.length;
        return endBlock();
      }
      if (lineComment && delimiterAt(line, pos, lineComment)) {
        stream.skipToEnd();
        return "comment";
      }
      if (startsBlock) {
        stream.pos += open.length;
        return endBlock();
      }
      if (byFirst.size) {
        if (folded.line !== line) folded = { line, text: normalize(line) };
        const { text } = folded;
        const found = byFirst
          .get(text[pos]!)
          ?.find((k) => text.startsWith(k.word, pos) && standsAlone(line, pos, k.word, WORD));
        if (found) {
          stream.pos += found.word.length;
          return found.token;
        }
      }
      const quote = line[pos]!;
      if (quote === '"' || quote === "'") {
        stream.next();
        for (let ch = stream.next(); ch != null && ch !== quote; ch = stream.next()) if (ch === "\\") stream.next();
        return "string";
      }
      if (stream.match(NUMBER)) return "number";
      if (!stream.match(wordRun)) stream.next();
      return null;
    },
    tokenTable: {
      customKeyword1: t.keyword,
      customKeyword2: t.atom,
      customKeyword3: t.annotation,
      customKeyword4: t.function(t.definition(t.variableName)),
    },
  };
}

const modes = new Map<string, { type: CustomFileType; key: string; desc: LanguageDescription }>();

/** The mode of the custom file type with this id; the same one until the type is edited. */
export function customFileTypeMode(id: string): LanguageDescription | null {
  const type = isCustomFileType(id) ? customFileTypes()[id] : undefined;
  if (!type) {
    modes.delete(id);
    return null;
  }
  const cached = modes.get(id);
  if (cached?.type === type) return cached.desc;
  const key = JSON.stringify(type);
  if (cached?.key === key) {
    cached.type = type;
    return cached.desc;
  }
  const support = new LanguageSupport(StreamLanguage.define(customFileTypeParser(type)));
  const desc = LanguageDescription.of({ name: id, support });
  modes.set(id, { type, key, desc });
  return desc;
}
