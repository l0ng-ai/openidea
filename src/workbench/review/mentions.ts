/** The `@query` being typed before the caret, with where it starts; null when not in a mention. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[^\w`])@([\w-]*)$/.exec(before);
  if (!m) return null;
  return { start: caret - m[2]!.length - 1, query: m[2]! };
}

/** `text` with the mention at `start…caret` replaced by `@login `; the new caret. */
export function insertMention(
  text: string,
  start: number,
  caret: number,
  login: string,
): { text: string; caret: number } {
  const insert = `@${login} `;
  return { text: text.slice(0, start) + insert + text.slice(caret), caret: start + insert.length };
}
