export interface EnvRow {
  key: string;
  value: string;
}

export const envRows = (env: Record<string, string>): EnvRow[] =>
  Object.entries(env).map(([key, value]) => ({ key, value }));

/** Env map from table rows; blank rows are ignored. */
export function envFromRows(rows: readonly EnvRow[]): { env: Record<string, string>; error?: string } {
  const env: Record<string, string> = {};
  for (const r of rows) {
    const key = r.key.trim();
    if (!key && !r.value) continue;
    if (!key) return { env, error: "Environment variable names can't be empty" };
    if (key in env) return { env, error: `Duplicate environment variable: ${key}` };
    env[key] = r.value;
  }
  return { env };
}

/** Parses the one-line field: `A=1;B=2`. */
export function parseEnv(text: string): Array<{ key: string; value: string }> {
  const entries: string[] = [];
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && (text[i + 1] === ";" || text[i + 1] === "\\")) cur += text[++i];
    else if (ch === ";") {
      entries.push(cur);
      cur = "";
    } else cur += ch;
  }
  entries.push(cur);
  const out: Array<{ key: string; value: string }> = [];
  for (const raw of entries) {
    const line = raw.trimStart();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out.push({ key: line.slice(0, eq).trim(), value: line.slice(eq + 1) });
  }
  return out;
}

const DOTENV_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r" };

/** A quoted value at the start of `text`, which may span lines, and the text after its closing quote. */
function quotedEnvValue(text: string): { value: string; rest: string } | null {
  const m = /^(?:'([^']*)'|"([^"\\]*(?:\\[^][^"\\]*)*)")/.exec(text);
  if (!m) return null;
  const value = m[1] ?? m[2]!.replace(/\\([^])/gu, (_, c: string) => DOTENV_ESCAPES[c] ?? c);
  return { value, rest: text.slice(m[0].length) };
}

/** `.env` lines, read as `crates/ide-run/src/envfile.rs` does, except that `${VAR}` stays as written. */
function parseDotenv(text: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trimStart().replace(/^export\s+/, "");
    const eq = line.indexOf("=");
    if (eq <= 0 || line.startsWith("#")) continue;
    const after = line.slice(eq + 1);
    let value = after.trim();
    if (/^["']/.test(value)) {
      const quoted = quotedEnvValue([after.trimStart(), ...lines.slice(i + 1)].join("\n"));
      const end = quoted ? lines.length - quoted.rest.split("\n").length : i;
      // Text after a quote on a later line: that quote opens another variable's value, this one is unclosed.
      if (quoted && (end === i || /^[^\S\n]*(?:#|\n|$)/.test(quoted.rest))) {
        value = quoted.value;
        i = end;
      }
    } else value = after.split(/\s#/, 1)[0]!.trim();
    out.push({ key: line.slice(0, eq).trim(), value });
  }
  return out;
}

/** Parses pasted variables: `.env` lines, or the text of the one-line field. */
export function parsePastedEnv(text: string): Array<{ key: string; value: string }> {
  const line = text.trim();
  if (line.includes("\n")) return parseDotenv(text);
  const quoted = quotedEnvValue(line.slice(line.indexOf("=") + 1).trimStart());
  const oneVariable = quoted ? /^\s*(#|$)/.test(quoted.rest) : !/;|\\\\/.test(line);
  return oneVariable ? parseDotenv(line) : parseEnv(line);
}

/** A `NAME=value` line that {@link parsePastedEnv} reads back, quoted only when the value needs it. */
export function envLine(key: string, value: string): string {
  const line = `${key}=${value}`;
  // An opening quote could close on a later line.
  if (!/^\s*["']/.test(value)) {
    const read = parsePastedEnv(line);
    if (read.length === 1 && read[0]!.value === value) return line;
  }
  if (!/['\r]/.test(value)) return `${key}='${value}'`;
  return `${key}="${value.replace(/["\\$]/g, "\\$&").replace(/\r/g, "\\r")}"`;
}

/** Rows as `NAME=value` lines (what Copy puts on the clipboard). */
export const rowsText = (rows: readonly EnvRow[]) => rows.map((r) => envLine(r.key, r.value)).join("\n");

/** Pasted variables replace rows with the same name and are appended otherwise. */
export function pasteRows(rows: readonly EnvRow[], text: string): EnvRow[] {
  const out = rows.filter((r) => r.key || r.value).map((r) => ({ ...r }));
  for (const p of parsePastedEnv(text)) {
    const existing = out.find((r) => r.key === p.key);
    if (existing) existing.value = p.value;
    else out.push(p);
  }
  return out;
}
