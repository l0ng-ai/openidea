export interface LogSearchOptions {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
}

export interface LogMatch {
  start: number;
  end: number;
}

export interface LogMatcher {
  /** Invalid regular expression (only when `regexp` is on). */
  invalid: boolean;
  /** No usable query: empty input or invalid regex. */
  matches(text: string): LogMatch[];
}

const WORD_CHAR = /^[\p{L}\p{N}_]$/u;

function charBefore(text: string, index: number): string {
  if (index <= 0) return "";
  const code = text.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && index >= 2) return text.slice(index - 2, index);
  return text[index - 1]!;
}

function charAfter(text: string, index: number): string {
  if (index >= text.length) return "";
  const code = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) return text.slice(index, index + 2);
  return text[index]!;
}

function wholeWord(text: string, start: number, end: number): boolean {
  return !WORD_CHAR.test(charBefore(text, start)) && !WORD_CHAR.test(charAfter(text, end));
}

/**
 * Compiles a log search query: literal or regular expression, optional case sensitivity and
 * whole-word boundaries. Matches are returned per line as UTF-16 ranges.
 */
export function createLogMatcher({ query, caseSensitive, wholeWord: words, regexp }: LogSearchOptions): LogMatcher {
  if (!query) return { invalid: false, matches: () => [] };
  const source = regexp ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let pattern: RegExp;
  try {
    pattern = new RegExp(source, caseSensitive ? "gu" : "giu");
  } catch {
    return { invalid: true, matches: () => [] };
  }
  return {
    invalid: false,
    matches(text) {
      const out: LogMatch[] = [];
      pattern.lastIndex = 0;
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        if (!match[0]) {
          // Zero-length matches would loop; a log search has nothing to highlight anyway.
          pattern.lastIndex++;
          if (pattern.lastIndex > text.length) break;
          continue;
        }
        const start = match.index;
        const end = start + match[0].length;
        if (!words || wholeWord(text, start, end)) out.push({ start, end });
      }
      return out;
    },
  };
}
