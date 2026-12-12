const closer: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

/** Kotlin LSP flattens the primary constructor, even when the source puts each property on its own line. */
export function formatDocSignature(text: string): string {
  if (text.length <= 80 || text.includes("\n")) return text;
  // Raw strings and interpolation expressions can contain unescaped quotes and commas.
  if (text.includes('"""') || text.includes("${")) return text;
  // Only reflow unambiguous constructor lists. An annotation or type bound can have its own parentheses.
  const header = /^(?:\w+ )*data class [\p{L}\p{N}_]+(?:<[^()]+>)?(?: (?:\w+ )*constructor)? *\(/u.exec(text);
  if (!header) return text;

  // Skip commas in strings, type arguments, function types and default expressions.
  const fields: string[] = [];
  const stack: string[] = [];
  let quote = "";
  let start = header[0].length;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote !== "`") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) return text;
    else if (closer[ch]) stack.push(closer[ch]);
    else if (ch === ">" && text[i - 1] === "-") continue;
    else if (!stack.length && (ch === "," || ch === ")")) {
      const field = text.slice(start, i).trim();
      if (field) fields.push(field + (ch === "," ? "," : ""));
      else if (ch === ",") return text;
      if (ch === ")") {
        if (fields.length < 2) return text;
        return header[0] + "\n    " + fields.join("\n    ") + "\n" + text.slice(i);
      }
      start = i + 1;
    } else if (")]}>".includes(ch) && stack.pop() !== ch) return text;
  }
  return text;
}
