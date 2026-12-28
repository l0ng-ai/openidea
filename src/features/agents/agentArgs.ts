import { tx } from "@/platform/i18n";

/** Splits arguments on whitespace, honoring single and double quotes. */
export function parseArgs(text: string): string[] {
  const out: string[] = [];
  let current: string | null = null;
  let quote: '"' | "'" | null = null;
  for (const ch of text.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      current ??= "";
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current !== null) {
        out.push(current);
        current = null;
      }
    } else {
      current = (current ?? "") + ch;
    }
  }
  if (quote) throw new Error(tx("Close the quoted argument before applying."));
  if (current !== null) out.push(current);
  return out;
}

/** Quotes one argv token at a time; `parseArgs` can read the result without shell expansion. */
export function formatArgs(args: readonly string[]): string {
  return args.map((arg) => (/^[\w./:=@%+,-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'"'"'`)}'`)).join(" ");
}
