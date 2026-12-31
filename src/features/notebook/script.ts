/** Notebook ↔ Python script in the `# %%` cell format (VS Code, Jupytext, PyCharm). */

export interface ScriptCell {
  cellType: string;
  source: string;
}

const MARKER = /^#\s?%%(.*)$/;
// The first line of a cell that `codeCell` commented out for its cell magic.
const COMMENTED_MAGIC = /^# [ \t]*%%[a-z!]/i;
// Statements a plain `python` can't run: IPython magics, shell escapes and help, alone or assigned.
const IPYTHON_LINE = /^\s*[%!?]/;
// A continuation line can start with a Python operator followed by a string, such as `% """` or `!= """`.
const MAGIC_LINE = /^\s*(?:!(?!=)|\?|%[a-z_%])/i;
const IPYTHON_VALUE = /^=\s*[%!]/;
const TRAILING_HELP = /^\?\??\s*$/;
const BLOCK = /^\s*(?:if|elif|else|for|while|with|try|except|finally|def|class|async|case)\b/;

/** `text` as comments. A line that starts with `%%` gets a backslash, or it would read as a cell marker. */
function commented(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `# ${line.replace(/^\s*(?=\\*%%)/, "$&\\")}` : "#"))
    .join("\n");
}

interface Statement {
  /** Its last line. */
  end: number;
  /** Only IPython can run it. */
  ipython: boolean;
  /** Length of the block header it follows on the same line, as in `if x: out = !ls`. */
  header?: number;
}

function statementAt(lines: string[], start: number): Statement {
  // A magic or shell command runs on over lines that end with a backslash, whatever quotes it has.
  const command = (at: number) => {
    while (at < lines.length - 1 && lines[at]!.endsWith("\\")) at++;
    return { end: at, ipython: true };
  };
  if (IPYTHON_LINE.test(lines[start]!)) return command(start);
  const block = BLOCK.test(lines[start]!);
  let header = 0;
  let offset = 0;
  let depth = 0;
  let quote = "";
  for (let at = start; at < lines.length; at++) {
    const line = lines[at]!;
    let continued = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === "\\") {
        continued = ++i === line.length;
      } else if (quote) {
        if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          quote = "";
        }
      } else if (ch === "#") break;
      else if (ch === '"' || ch === "'") {
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      } else if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch) && depth) depth--;
      else if (depth) continue;
      else if (ch === "=" && IPYTHON_VALUE.test(line.slice(i))) return { ...command(at), header };
      else if (ch === ":" && block && !header && line[i + 1] !== "=") header = offset + i + 1;
      else if (ch === "?" && TRAILING_HELP.test(line.slice(i))) return { end: at, ipython: true };
    }
    offset += line.length + 1;
    if (!continued && quote.length === 1) quote = "";
    if (!depth && !quote && !continued) return { end: at, ipython: false };
  }
  return { end: lines.length - 1, ipython: false };
}

const indentOf = (line: string) => line.length - line.trimStart().length;

function codeCell(source: string): string {
  // A cell magic (`%%bash`, `%%html`) makes the whole cell something other than Python.
  if (source.trimStart().startsWith("%%")) return commented(source.replace(/^\s*\n/, "")).replace("\\", "");
  const lines = source.split("\n");
  const base = indentOf(lines.find((line) => /^\s*[^\s#]/.test(line)) ?? "");
  const out: string[] = [];
  for (let start = 0; start < lines.length;) {
    const { end, ipython, header } = statementAt(lines, start);
    const text = lines.slice(start, end + 1).join("\n");
    const indent = header ? header + indentOf(text.slice(header)) : indentOf(text);
    if (!ipython) out.push(escapeMarkers(lines.slice(start, end + 1)));
    // It may be all there is in an `if` or `try` block, which can't be left empty.
    else if (header || indent > base) out.push(`${text.slice(0, indent)}pass  ${commented(text.slice(indent))}`);
    else out.push(commented(text));
    start = end + 1;
  }
  return out.join("\n");
}

/** Python code with a backslash in each comment that would read as a cell marker. */
function escapeMarkers(lines: string[]): string {
  for (let at = 0; at < lines.length; at++) {
    const end = stringEnd(lines, at);
    lines[at] = lines[at]!.replace(/^#\s*(?=\\*%%)/, "$&\\");
    at = end;
  }
  return lines.join("\n");
}

export function notebookToScript(cells: ScriptCell[]): string {
  const parts = cells.map((cell) => {
    const source = cell.source.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    if (cell.cellType === "code") return source ? `# %%\n${codeCell(source)}` : "# %%";
    const kind = cell.cellType === "markdown" ? "markdown" : "raw";
    return source ? `# %% [${kind}]\n${commented(source)}` : `# %% [${kind}]`;
  });
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

function uncommented(lines: string[]): string[] {
  return lines.map((line) => line.replace(/^# (\s*)\\(?=\\*%%)/, "$1").replace(/^#( |$)/, ""));
}

function trimBlank(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]!.trim()) start++;
  while (end > start && !lines[end - 1]!.trim()) end--;
  return lines.slice(start, end).join("\n");
}

/** Where the cell magic commented out from line `at` on ends; -1 if that isn't a cell of comments only. */
function commentedMagicEnd(lines: string[], at: number): number {
  if (!COMMENTED_MAGIC.test(lines[at] ?? "")) return -1;
  let end = at + 1;
  for (; end < lines.length && !MARKER.test(lines[end]!); end++)
    if (lines[end]!.trim() && !lines[end]!.startsWith("#")) return -1;
  return end;
}

/**
 * The Markdown or raw cell from line `at` on whose text is one triple-quoted string, as Jupytext and
 * VS Code also accept; null if there is anything else in it. Like Jupytext, leaves escapes as written.
 */
function quotedCell(lines: string[], at: number): { source: string; end: number } | null {
  while (at < lines.length && !lines[at]!.trim()) at++;
  const open = /^[rR]?("""|''')/.exec(lines[at] ?? "");
  if (!open) return null;
  const quote = open[1]!;
  const closeIn = (line: string) => {
    for (const token of line.matchAll(/\\.|"""|'''/g)) if (token[0] === quote) return token.index;
    return -1;
  };
  const text: string[] = [];
  let line = lines[at]!.slice(open[0].length);
  let close = closeIn(line);
  while (close < 0) {
    text.push(line);
    if (++at >= lines.length) return null;
    line = lines[at]!;
    close = closeIn(line);
  }
  text.push(line.slice(0, close));
  let end = at + 1;
  while (end < lines.length && !lines[end]!.trim()) end++;
  if (line.slice(close + quote.length).trim() || (end < lines.length && !MARKER.test(lines[end]!))) return null;
  return { source: trimBlank(text), end };
}

/** The quotes of the string that goes on after `line`, which starts inside one opened by `quote`, if any. */
function openQuote(line: string, quote: string): string {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\") {
      if (++i === line.length) return quote;
    } else if (quote) {
      if (line.startsWith(quote, i)) {
        i += quote.length - 1;
        quote = "";
      }
    } else if (ch === "#") break;
    else if (ch === '"' || ch === "'") {
      quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length - 1;
    }
  }
  return quote.length === 3 ? quote : "";
}

/** The last line of the string that code line `start` leaves open; `start` if none or it never closes. */
function stringEnd(lines: string[], start: number): number {
  let quote = "";
  for (let at = start; at < lines.length; at++) {
    quote = openQuote(lines[at]!, quote);
    if (!quote) return at;
  }
  return start;
}

export function scriptToCells(text: string): ScriptCell[] {
  const cells: ScriptCell[] = [];
  let type = "code";
  let lines: string[] = [];
  let marked = false;
  const flush = () => {
    const body = type === "code" ? lines : uncommented(lines);
    const source = trimBlank(body);
    // Text before the first marker is a cell only when it has content.
    if (marked || source) cells.push({ cellType: type, source });
  };
  const all = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < all.length; i++) {
    const line = all[i]!;
    const marker = MARKER.exec(line);
    if (!marker) {
      // A marker inside a string is text, as in Jupytext.
      const end = type === "code" && !MAGIC_LINE.test(line) ? stringEnd(all, i) : i;
      lines.push(type === "code" ? line.replace(/^(#\s*)\\(?=\\*%%)/, "$1") : line);
      while (i < end) lines.push(all[++i]!);
      continue;
    }
    flush();
    const rest = marker[1]!.trim().toLowerCase();
    type = /^(?:\[(?:markdown|md)\]|(?:markdown|md)(?:\s|$))/.test(rest)
      ? "markdown"
      : /^\[raw\]/.test(rest)
        ? "raw"
        : "code";
    lines = [];
    // A marker inside the string is text, so the cell is read up to the closing quotes.
    const quoted = type === "code" ? null : quotedCell(all, i + 1);
    marked = !quoted;
    if (quoted) {
      cells.push({ cellType: type, source: quoted.source });
      i = quoted.end - 1;
      continue;
    }
    // `# %%bash` right under a bare `# %%` is that cell's magic, not a marker.
    const end = rest ? -1 : commentedMagicEnd(all, i + 1);
    if (end >= 0) {
      lines = uncommented(all.slice(i + 1, end));
      i = end - 1;
    }
  }
  flush();
  return cells;
}

/** nbformat lines: each but the last keeps its `\n`. */
function sourceLines(source: string): string[] {
  if (!source) return [];
  const lines = source.split("\n");
  return lines.map((line, i) => (i < lines.length - 1 ? `${line}\n` : line));
}

export function scriptToNotebook(text: string, newId: () => string = () => crypto.randomUUID()): string {
  const cells = scriptToCells(text).map(({ cellType, source }) => ({
    cell_type: cellType,
    id: newId(),
    metadata: {},
    source: sourceLines(source),
    ...(cellType === "code" ? { execution_count: null, outputs: [] } : {}),
  }));
  const notebook = {
    cells,
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python" },
    },
    nbformat: 4,
    nbformat_minor: 5,
  };
  return `${JSON.stringify(notebook, null, 1)}\n`;
}

/** Cells of an `.ipynb` file's text; throws unless it is nbformat 4. */
export function notebookCells(text: string): ScriptCell[] {
  const root: unknown = JSON.parse(text);
  const nb = root as { nbformat?: unknown; cells?: unknown };
  if (!root || typeof root !== "object" || nb.nbformat !== 4 || !Array.isArray(nb.cells))
    throw new Error("Only nbformat 4 notebooks can be converted");
  return nb.cells.map((cell: { cell_type?: unknown; source?: unknown }) => ({
    cellType: typeof cell.cell_type === "string" ? cell.cell_type : "raw",
    source: Array.isArray(cell.source) ? cell.source.join("") : typeof cell.source === "string" ? cell.source : "",
  }));
}
