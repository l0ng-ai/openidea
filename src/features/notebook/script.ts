/** Notebook ↔ Python script in the `# %%` cell format (VS Code, Jupytext, PyCharm). */

export interface ScriptCell {
  cellType: string;
  source: string;
}

const MARKER = /^#\s?%%(.*)$/;
// The first line of a cell that `codeCell` commented out for its cell magic.
const COMMENTED_MAGIC = /^# %%[a-z!]/i;
// Lines a plain `python` can't run: IPython magics, shell escapes, help.
const IPYTHON_LINE = /^\s*[%!?]/;

function commented(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `# ${line}` : "#"))
    .join("\n");
}

function codeCell(source: string): string {
  // A cell magic (`%%bash`, `%%html`) makes the whole cell something other than Python.
  if (source.trimStart().startsWith("%%")) return commented(source);
  // IPython escapes start a statement, not a line continued by brackets or a backslash.
  let depth = 0;
  let quote = "";
  let continued = false;
  return source
    .split("\n")
    .map((line) => {
      if (!depth && !quote && !continued && IPYTHON_LINE.test(line)) return `# ${line}`;
      continued = false;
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
      }
      if (!continued && quote.length === 1) quote = "";
      return line;
    })
    .join("\n");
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
  return lines.map((line) => line.replace(/^#( |$)/, ""));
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
      lines.push(line);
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
    marked = true;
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
