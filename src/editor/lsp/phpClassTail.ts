import type { CompletionItem } from "@/platform/ipc";

/** Where a PHP class name is only named, in the statement up to it: imports, type positions, attributes. */
const NAMED_ONLY: readonly RegExp[] = [
  /^\s*use\b/,
  /\b(extends|implements|instanceof|insteadof|namespace)\b[^;{]*$/i,
  /\bcatch\s*\([^)]*$/i,
  /\b(function|fn)\b[^;{=]*\([^)]*$/i,
  /\b(public|protected|private|readonly|var|const|static|abstract|final)\s+\??[\w\\|&]*$/i,
  // A return type, or one more member of a union / intersection type.
  /\)\s*:\s*\??(?:[\w\\]+[|&])*$/,
  /[|]\s*$/,
  /#\[[^\]]*$/,
];
const COMMENT = /^\s*(\*|\/\/|\/\*|#(?!\[))/;

/** Whether `text`, a line up to the caret, ends inside a quoted string. */
function inString(text: string): boolean {
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote && ch === "\\") i++;
    else if (quote) quote = ch === quote ? "" : quote;
    else if (ch === '"' || ch === "'") quote = ch;
  }
  return quote !== "";
}

const AFTER_NAME = /^\s*(::|\(|\$|&|\.\.\.|\\)|^[\p{L}\p{N}_]/u;
const AFTER_NEW = /\bnew\s+\\?(?:[\p{L}\p{N}_]+\\)*$/u;

/**
 * Code Completion › Insert parentheses automatically, for PHP class names: `AuthService` picked
 * in an expression gets `::` (a static member or constant follows), and after `new` it gets `()`
 * with the caret inside for the constructor's arguments. Null where the name is only named
 * (`use`, `extends`, a parameter or return type, `catch`), or `::` / `(` already follows.
 * `above` is the text before the line, for a parameter list or an `implements` that spans lines.
 */
export function phpClassTail(
  item: Pick<CompletionItem, "kind" | "insertText" | "isSnippet">,
  languageId: string | undefined,
  line: { from: number; text: string },
  start: number,
  end: number,
  above = "",
): { text: "::" | "()"; inside: boolean } | null {
  if (languageId !== "php" || item.isSnippet || !item.insertText || /[(<[{$:]/.test(item.insertText)) return null;
  if (item.kind !== "class" && item.kind !== "enum") return null;
  if (AFTER_NAME.test(line.text.slice(end - line.from))) return null;
  const before = line.text.slice(0, start - line.from);
  if (AFTER_NEW.test(before)) return item.kind === "class" ? { text: "()", inside: true } : null;
  if (COMMENT.test(before) || inString(before)) return null;
  const statement = (above + before).split(/[;{}]/).at(-1)!;
  if (NAMED_ONLY.some((re) => re.test(statement))) return null;
  return { text: "::", inside: false };
}
