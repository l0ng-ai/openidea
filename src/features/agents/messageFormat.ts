/**
 * The Markdown a sent message shows in place: `code`, **bold**, *italic*, headings and bullets.
 * People paste logs and code outside ``` blocks, so only marks that can hardly mean anything else
 * count: `__init__`, `*.ts`, `src/**` and `**kwargs` stay as written, and so do `# ` (a comment), `* `
 * (a line of a log or of a comment) and all of a diff. A plain ``` block has all of Markdown.
 */
export interface TextRange {
  from: number;
  to: number;
}

export interface FormatSpan extends TextRange {
  kind: "code" | "strong" | "em" | "heading" | "bullet";
  /** What shows, without the marks. */
  inner: TextRange;
}

// No lookbehind: older WebKit cannot parse it. Chinese and Japanese run on without a space before a mark.
const BEFORE = "(^|[\\s(\"'\\u3000-\\u9fff\\uff00-\\uffef])";
// The lengths are bounded so a long pasted line stays cheap.
const INLINE = [
  { kind: "code", mark: 1, pattern: /(^|[^`\\\w=$])`([^`\n]{1,500})`(?![`\w])/gm },
  {
    kind: "strong",
    mark: 2,
    pattern: new RegExp(`${BEFORE}\\*\\*([^\\s*/](?:[^\\n]{0,500}?[^\\s*])?)\\*\\*(?![\\w*])`, "gm"),
  },
  {
    kind: "em",
    mark: 1,
    pattern: new RegExp(`${BEFORE}\\*([\\p{L}\\p{N}"'(\`[](?:[^*\\n]{0,500}?[^\\s*/])?)\\*(?![\\w*])`, "gmu"),
  },
] as const;
const HEADING = /^(#{2,6} +)(\S.*)$/gm;
const BULLET = /^([ \t]*)- (?=\S)(?!- )/gm;
const DIFF = /^(?:diff --git |@@ |\+)/m;

/**
 * The formatted parts of `text`, outer before inner. They nest whole or not at all, also with `held`
 * (the links, files and commands in it), and code never takes in one of `files`: those stay chips.
 */
export function formatSpans(text: string, held: readonly TextRange[], files: readonly TextRange[]): FormatSpan[] {
  if (DIFF.test(text)) return [];
  const out: FormatSpan[] = [];
  for (const m of text.matchAll(HEADING))
    out.push({
      kind: "heading",
      from: m.index,
      to: m.index + m[0].length,
      inner: { from: m.index + m[1]!.length, to: m.index + m[0].length },
    });
  for (const m of text.matchAll(BULLET)) {
    const from = m.index + m[1]!.length;
    out.push({ kind: "bullet", from, to: from + 1, inner: { from, to: from } });
  }
  const contains = (a: TextRange, b: TextRange) => a.from <= b.from && a.to >= b.to;
  for (const { kind, mark, pattern } of INLINE)
    for (const m of text.matchAll(pattern)) {
      const from = m.index + m[1]!.length;
      const to = m.index + m[0].length;
      const span: FormatSpan = { kind, from, to, inner: { from: from + mark, to: to - mark } };
      const clear = (r: TextRange) => r.to <= from || r.from >= to || contains(span.inner, r);
      if (!held.every(clear)) continue;
      if (kind === "code" && files.some((f) => contains(span, f))) continue;
      if (out.every((s) => clear(s) || (s.kind !== "code" && contains(s.inner, span)))) out.push(span);
    }
  return out.sort((a, b) => a.from - b.from || b.to - a.to);
}
