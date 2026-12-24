import { Renderer, type Token, type Tokens } from "marked";

export const ALERT_MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i;
/** Callout style and heading. The heading is part of the document, so it is not translated. */
const ALERTS: Record<string, readonly [callout: string, heading: string]> = {
  note: ["note", "Note"],
  tip: ["tip", "Tip"],
  important: ["important", "Important"],
  warning: ["warning", "Warning"],
  caution: ["danger", "Caution"],
};
const defaultRenderer = new Renderer();

/** The inline tokens after the first `length` characters, which must be plain text. */
function dropText(tokens: Token[], length: number): Token[] | null {
  let rest = length;
  for (const [i, token] of tokens.entries()) {
    if (rest === 0) return tokens.slice(i);
    if (token.type !== "text" && token.type !== "br") return null;
    if (token.raw.length > rest) {
      const text = { ...token, raw: token.raw.slice(rest), text: (token as Tokens.Text).text.slice(rest) };
      return [text, ...tokens.slice(i + 1)];
    }
    rest -= token.raw.length;
  }
  return [];
}

/** A quote whose first line is `[!NOTE]`, `[!TIP]`, … is an alert, as on GitHub. */
export function renderBlockquote(this: Renderer, quote: Tokens.Blockquote): string {
  const [first, ...others] = quote.tokens;
  const marker = first?.type === "paragraph" ? ALERT_MARKER.exec((first as Tokens.Paragraph).text) : null;
  const inline = marker && dropText((first as Tokens.Paragraph).tokens, marker[0].length);
  // Without any text it stays a quote.
  if (!marker || !inline || (!inline.length && !others.some((t) => t.type !== "space")))
    return defaultRenderer.blockquote.call(this, quote);
  const [callout, heading] = ALERTS[marker[1]!.toLowerCase()]!;
  const body = inline.length ? [{ ...first!, tokens: inline } as Token, ...others] : others;
  return `<aside data-mdx-callout="${callout}"><p data-mdx-callout-title="">${heading}</p>\n${this.parser.parse(body)}</aside>\n`;
}
