/** A quoted value, its own quote doubled inside, that ends the pair. */
const QUOTED = /^[^\S\n]*(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)")[^\S\n]*(?=[;\n]|$)/;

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
    env[key] = quoted
      ? (quoted[1]?.replaceAll("''", "'") ?? quoted[2]!.replaceAll('""', '"'))
      : pair.slice(eq + 1).trim();
  }
  return env;
}

/** The text {@link parseAgentEnv} reads back; a value is quoted only when it needs it. */
export function formatAgentEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([name, value]) => {
      if (!/[;\n]|^["']/.test(value) && value === value.trim()) return `${name}=${value}`;
      const quote = value.includes("'") ? '"' : "'";
      return `${name}=${quote}${value.replaceAll(quote, quote + quote)}${quote}`;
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
