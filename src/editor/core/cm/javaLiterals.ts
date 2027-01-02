import type { Input, SyntaxNode } from "@lezer/common";

/** Where a Java string literal's or text block's text is, between its quotes; an unclosed one runs to its end. */
export function literalBounds(literal: SyntaxNode, input: Input): { from: number; to: number } {
  const quote = literal.name === "TextBlock" ? 3 : 1;
  const raw = input.read(literal.from, literal.to);
  const closed = raw.length >= 2 * quote && raw.endsWith(quote === 3 ? '"""' : '"');
  return { from: literal.from + quote, to: closed ? literal.to - quote : literal.to };
}
