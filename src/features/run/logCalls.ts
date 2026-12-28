/**
 * The logging statements a console line can come from, as IDEA finds them for a logger's class: the
 * constant parts of a statement's message appear in the line, in order. A textual scan, not a parse;
 * a statement whose message has no constant text is never found.
 */

/** Strings (kept) and comments (blanked), so that neither hides in the other. */
const STRING_OR_COMMENT_RE = /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const LOG_CALL_RE =
  /\b\w*log(?:ger)?\w*(?:\(\))?\s*(?:\?|!!)?\.\s*(?:at\w+\(\)\s*\.\s*)?(?:trace|debug|info|warn|warning|error|fatal|severe|config|fine|finer|finest|log)\s*[({]/gi;
/** `{}`, `{0}`, `%s`, `%5.2f`, `$name`, `${…}`: values the logger or the language filled in. */
const PLACEHOLDER_RE = /\{\d*\}|%[-+#0,( ]*\d*(?:\.\d+)?[a-zA-Z]|\$\{[^}]*\}|\$\w+/;
const ESCAPES: Record<string, string> = { t: "\t", n: "\n", r: "\r", s: " " };

/** The arguments of the call whose bracket opens at `open`, two at most: a marker or a level may come first. */
function firstArguments(code: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let from = open + 1;
  const token = /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[()[\]{},]/g;
  token.lastIndex = open;
  for (let m = token.exec(code); m; m = token.exec(code)) {
    if ("([{".includes(m[0])) depth++;
    else if (")]}".includes(m[0])) depth--;
    const ends = depth === 0;
    if (!ends && !(depth === 1 && m[0] === ",")) continue;
    args.push(code.slice(from, m.index));
    if (ends || args.length === 2) break;
    from = m.index + 1;
  }
  return args;
}

/** The constant parts of a message expression, up to its first line break: the console shows one line. */
function constantParts(expression: string): string[] {
  const parts: string[] = [];
  for (const [literal] of expression.matchAll(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"/g)) {
    const quotes = literal.startsWith('"""') ? 3 : 1;
    const text = literal.slice(quotes, -quotes).replace(/\\(.)/g, (_, c: string) => ESCAPES[c] ?? c);
    const [line, ...rest] = text.split(/[\r\n]/);
    parts.push(...line!.split(PLACEHOLDER_RE));
    if (rest.length) break;
  }
  return parts.filter(Boolean);
}

/** The 0-based lines of the logging statements in `source` that can have printed `message`. */
export function logCallLines(source: string, message: string): number[] {
  const code = source.replace(STRING_OR_COMMENT_RE, (s) => (s.startsWith("/") ? s.replace(/[^\n]/g, " ") : s));
  const lines = new Set<number>();
  for (const call of code.matchAll(LOG_CALL_RE)) {
    const parts = firstArguments(code, call.index + call[0].length - 1)
      .map(constantParts)
      .find((p) => p.some((part) => part.trim()));
    if (!parts) continue;
    let at = 0;
    const printed = parts.every((part) => {
      const found = message.indexOf(part, at);
      at = found + part.length;
      return found >= 0;
    });
    if (printed) lines.add(code.slice(0, call.index).split("\n").length - 1);
  }
  return [...lines];
}
