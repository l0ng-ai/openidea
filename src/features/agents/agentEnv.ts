import type { McpKeyValue } from "@/bindings";

/** A quoted value, its own quote doubled inside, that `end` or the end of the text follows. */
const quotedBefore = (end: string) =>
  new RegExp(String.raw`^[^\S\n]*(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)")[^\S\n]*(?=${end}|$)`);
const QUOTED = quotedBefore("[;\\n]");
const QUOTED_LINE = quotedBefore("\\n");

const unquote = ([, single, double]: RegExpExecArray) => single?.replaceAll("''", "'") ?? double!.replaceAll('""', '"');

function quote(value: string): string {
  const mark = value.includes("'") ? '"' : "'";
  return `${mark}${value.replaceAll(mark, mark + mark)}${mark}`;
}

/**
 * `NAME=value` pairs separated by `;` or new lines. A value in quotes may hold
 * both; backslashes are literal, for Windows paths.
 */
export function parseAgentEnv(text: string, invalid: (pair: string) => Error): Record<string, string> {
  const env: Record<string, string> = {};
  let rest = text;
  while (rest) {
    let pair = /^[^;\n]*/.exec(rest)![0];
    const eq = pair.indexOf("=");
    const quoted = eq < 0 ? null : QUOTED.exec(rest.slice(eq + 1));
    if (quoted) pair = rest.slice(0, eq + 1 + quoted[0].length);
    rest = rest.slice(pair.length + 1);
    if (!pair.trim()) continue;
    const key = eq < 0 ? "" : pair.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw invalid(pair.trim());
    env[key] = quoted ? unquote(quoted) : pair.slice(eq + 1).trim();
  }
  return env;
}

/** The text {@link parseAgentEnv} reads back; a value is quoted only when it needs it. */
export function formatAgentEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([name, value]) => {
      if (!/[;\n]|^["']/.test(value) && value === value.trim()) return `${name}=${value}`;
      return `${name}=${quote(value)}`;
    })
    .join("; ");
}

/** `next` with the line breaks of values that weren't edited: a one-line input drops them. */
export function keepLineBreaks(old: Record<string, string>, next: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(next).map(([name, value]) => {
      const before = Object.hasOwn(old, name) ? old[name] : undefined;
      return [name, before?.replace(/[\r\n]/g, "") === value ? before : value];
    }),
  );
}

/**
 * One `NAME=value` (or `NAME: value`) per line. A value in quotes may span lines
 * and keeps the spaces around it.
 */
export function parseEnvLines(text: string): McpKeyValue[] {
  const env: McpKeyValue[] = [];
  let rest = text;
  while (rest) {
    let line = /^[^\n]*/.exec(rest)![0];
    const separator = line.search(/[=:]/);
    const quoted = separator < 0 ? null : QUOTED_LINE.exec(rest.slice(separator + 1));
    if (quoted) line = rest.slice(0, separator + 1 + quoted[0].length);
    rest = rest.slice(line.length + 1);
    const name = (separator < 0 ? line : line.slice(0, separator)).trim();
    if (!name) continue;
    env.push({ name, value: quoted ? unquote(quoted) : separator < 0 ? "" : line.slice(separator + 1).trim() });
  }
  return env;
}

/** The text {@link parseEnvLines} reads back; a value is quoted only when it needs it. */
export function formatEnvLines(env: readonly McpKeyValue[]): string {
  return env
    .map(({ name, value }) => `${name}=${/\n|^["']/.test(value) || value !== value.trim() ? quote(value) : value}`)
    .join("\n");
}
