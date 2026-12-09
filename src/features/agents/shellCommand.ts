/** Reading what an agent's shell command does, from its text alone. */

/** A leading `cd <dir> &&` (or `;`), with the directory quoted or bare. */
const LEADING_CD = /^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*/;

/** `command` without the `cd <dir> &&` agents put before it, and that folder; `null` when there is none. */
export function splitLeadingCd(command: string): { command: string; dir: string | null } {
  const match = LEADING_CD.exec(command);
  if (!match || match[0].length === command.length) return { command, dir: null };
  const dir = match[1]!.replace(/^(["'])(.*)\1$/, "$2").replace(/\/+$/, "");
  return { command: command.slice(match[0].length), dir };
}

// Only skip setup with literal arguments. Compound shell syntax can fall back to the generic status.
const literalWord = /(?:"[^"$`\\]*"|'[^']*'|[\w./:\\@%+,~=-]+)/.source;
const separator = /[ \t]*(?:&&|;|\r?\n)/.source;
const cdPrefix = new RegExp(String.raw`^cd[ \t]+${literalWord}${separator}\s*`);
const assignmentPrefix = new RegExp(String.raw`^[A-Za-z_][A-Za-z0-9_]*=(?:${literalWord})?(?:${separator}|[ \t]+)\s*`);
const firstWord = new RegExp(String.raw`^(${literalWord})(?=[\s;&|]|$)`);
const shellKeywords = new Set(
  "if then else elif fi for while until do done case esac in function export unset source cd".split(" "),
);

export function commandProgram(command: string): string | null {
  let rest = command.trimStart();
  for (;;) {
    const setup = cdPrefix.exec(rest) ?? assignmentPrefix.exec(rest);
    if (!setup) break;
    rest = rest.slice(setup[0].length);
  }
  const word = firstWord.exec(rest)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
  if (!word || shellKeywords.has(word)) return null;
  const program = word.split(/[\\/]/).at(-1);
  return program && /^[\w][\w.+-]*$/.test(program) ? program : null;
}

/** A short shell fragment for the collapsed row. The detail view keeps the original script. */
export function commandPreview(command: string): string {
  const script = command.trim();
  if (!script) return "";
  const limit = 32;
  // Quotes and escapes keep separators inside an argument (e.g. git log --format='%h|%s').
  const first = /^(?:'[^'\r\n]*'|"(?:\\[^\r\n]|[^"\\\r\n])*"|\\[^\r\n]|[^"'\\;&|\r\n])+/.exec(script)?.[0].trimEnd();
  if (first === script && first.length <= limit) return first;

  const loop = /^(for\s+[A-Za-z_][\w]*\s+in)\s/.exec(script);
  if (loop) return `${loop[1]} …`;
  if (first && first.length <= limit && !/^(?:cd\s|[A-Za-z_][\w]*=)/.test(first)) return `${first} …`;
  const prefix = commandProgram(script) || script.split(/[\r\n]/, 1)[0]!;
  return `${Array.from(prefix).slice(0, limit).join("").trimEnd()} …`;
}
