/**
 * LSP snippet syntax → `@codemirror/autocomplete` snippet templates.
 *
 * LSP: `$1`, `${1}`, `${1:default}` (nestable), `${1|a,b|}`, `$0`, `$VAR`,
 * `${VAR:default}`, transforms `${1/re/fmt/}`, backslash escapes for `$ } \`.
 * CodeMirror: `${1}`, `${1:name}`, `${name}`, `${0}` (final caret); literal
 * braces must be escaped as `\{` / `\}`; field names cannot contain braces or
 * span lines and nested fields are not supported, so nested placeholders are
 * flattened into their parent's text.
 */

export type SnippetNode =
  | { t: "text"; v: string }
  | { t: "tab"; n: number; children: SnippetNode[] | null }
  | { t: "choice"; n: number; options: string[] }
  | { t: "var"; name: string; children: SnippetNode[] | null };

/** Deeper placeholders are text: the parser recurses. */
const MAX_DEPTH = 100;

/** With `variables`, any other `$NAME` and `${NAME…}`, and every variable's transform, stays text. */
export function parseSnippet(src: string, variables?: { has(name: string): boolean }): SnippetNode[] {
  let i = 0;
  /** Where a `$` turned out to be text: an enclosing one that fails too parses its content again. */
  const failed = new Set<number>();
  /** The end came before a `}`, so the enclosing placeholders have none either. */
  let unclosed = false;
  let depth = 0;

  const parseSeq = (inside: boolean): SnippetNode[] => {
    const out: SnippetNode[] = [];
    let text = "";
    const flush = () => {
      if (text) out.push({ t: "text", v: text });
      text = "";
    };
    if (inside) depth++;
    while (i < src.length) {
      const c = src[i]!;
      if (c === "\\" && i + 1 < src.length && "$}\\".includes(src[i + 1]!)) {
        text += src[i + 1];
        i += 2;
        continue;
      }
      if (inside && c === "}") break;
      if (c === "$") {
        const node = parseDollar();
        if (node) {
          flush();
          out.push(node);
          continue;
        }
        if (inside && unclosed) break;
        unclosed = false;
      }
      text += c;
      i++;
    }
    if (inside) {
      depth--;
      if (i >= src.length) unclosed = true;
    }
    flush();
    return out;
  };

  const readInt = (): number | null => {
    const m = /^\d+/.exec(src.slice(i));
    if (!m) return null;
    i += m[0].length;
    return Number(m[0]);
  };
  const readName = (): string | null => {
    const m = /^[_a-zA-Z][_a-zA-Z0-9]*/.exec(src.slice(i));
    if (!m) return null;
    i += m[0].length;
    return m[0];
  };
  /** Skips a `/regex/format/options}` transform, leaving `i` after the closing brace. */
  const skipTransform = (): boolean => {
    i++; // leading slash
    if (src[i] === "/") return false; // a shell's `${1//a/b}`
    let segment = 0; // 0 regex, 1 format, 2 options
    let braces = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (segment < 2 && c === "/" && braces === 0) segment++;
      else if (segment === 1 && c === "{") braces++;
      else if (segment === 1 && c === "}" && braces > 0) braces--;
      // A shell's `${1/a/b}` ends here.
      else if (segment === 1 && c === "}" && variables) return false;
      else if (segment === 2) {
        i++;
        if (c === "}") return true;
        if (!/[a-z]/i.test(c)) return false; // not regex flags
        continue;
      }
      i++;
    }
    return false;
  };

  const parseDollar = (): SnippetNode | null => {
    const start = i;
    if (depth > MAX_DEPTH || failed.has(start)) return null;
    i++; // $
    if (src[i] !== "{") {
      const n = readInt();
      if (n !== null) return { t: "tab", n, children: null };
      const name = readName();
      if (name !== null && (!variables || variables.has(name))) return { t: "var", name, children: null };
      i = start;
      return null;
    }
    i++; // {
    const fail = () => {
      failed.add(start);
      i = start;
      return null;
    };
    const n = readInt();
    if (n !== null) {
      const c = src[i];
      if (c === "}") {
        i++;
        return { t: "tab", n, children: null };
      }
      if (c === ":") {
        i++;
        const children = parseSeq(true);
        if (src[i] !== "}") return fail();
        i++;
        return { t: "tab", n, children };
      }
      if (c === "|") {
        i++;
        const options: string[] = [];
        let cur = "";
        while (i < src.length) {
          const ch = src[i]!;
          if (ch === "\\" && i + 1 < src.length && "$}\\,|".includes(src[i + 1]!)) {
            cur += src[i + 1];
            i += 2;
          } else if (ch === ",") {
            options.push(cur);
            cur = "";
            i++;
          } else if (ch === "|" && src[i + 1] === "}") {
            options.push(cur);
            i += 2;
            return { t: "choice", n, options };
          } else {
            cur += ch;
            i++;
          }
        }
        return fail();
      }
      if (c === "/") return skipTransform() ? { t: "tab", n, children: null } : fail();
      return fail();
    }
    const name = readName();
    if (name === null) return fail();
    const c = src[i];
    // The `${1:/upcase}` of a transform is no placeholder.
    if (variables && (c === "/" || !variables.has(name)))
      return c === "/" && skipTransform() ? { t: "text", v: src.slice(start, i) } : fail();
    if (c === "}") {
      i++;
      return { t: "var", name, children: null };
    }
    if (c === ":") {
      i++;
      const children = parseSeq(true);
      if (src[i] !== "}") return fail();
      i++;
      return { t: "var", name, children };
    }
    if (c === "/") return skipTransform() ? { t: "var", name, children: null } : fail();
    return fail();
  };

  return parseSeq(false);
}

export type SnippetVariables = Record<string, string | undefined>;

const escapeText = (s: string) => s.replace(/[{}]/g, "\\$&");

/** Plain text of nodes (nested fields contribute their default text). */
function flatten(nodes: SnippetNode[], vars: SnippetVariables): string {
  let out = "";
  for (const n of nodes) {
    if (n.t === "text") out += n.v;
    else if (n.t === "tab") out += n.children ? flatten(n.children, vars) : "";
    else if (n.t === "choice") out += n.options[0] ?? "";
    else {
      const v = vars[n.name];
      out += v !== undefined ? v : n.children ? flatten(n.children, vars) : n.name;
    }
  }
  return out;
}

function field(n: number | string, text: string): string {
  if (!text) return `\${${n}}`;
  // CodeMirror field names cannot contain braces or newlines: keep the text, lose the selection.
  if (/[{}\n\r]/.test(text)) return `\${${n}}${escapeText(text)}`;
  return `\${${n}:${text}}`;
}

/** Converts an LSP snippet into a CodeMirror snippet template. */
export function lspSnippetToCm(snippet: string, vars: SnippetVariables = {}): string {
  const nodes = parseSnippet(snippet);
  const hasField = nodes.some(
    (n) => n.t === "tab" || n.t === "choice" || (n.t === "var" && vars[n.name] === undefined && !n.children),
  );
  const defaults = new Map<number, string>();
  for (const node of nodes) {
    if (node.t === "text" || node.t === "var" || node.n === 0 || defaults.has(node.n)) continue;
    if (node.t === "choice") defaults.set(node.n, node.options[0] ?? "");
    else if (node.children) defaults.set(node.n, flatten(node.children, vars));
  }
  let out = "";
  for (const n of nodes) {
    if (n.t === "text") out += escapeText(n.v);
    else if (n.t === "tab") out += field(n.n, defaults.get(n.n) ?? (n.children ? flatten(n.children, vars) : ""));
    else if (n.t === "choice") out += field(n.n, defaults.get(n.n) ?? n.options[0] ?? "");
    else {
      const v = vars[n.name];
      if (v !== undefined) out += escapeText(v);
      else if (n.children) out += escapeText(flatten(n.children, vars));
      // Unknown variable: LSP inserts its name as a placeholder.
      else out += field(n.name, "");
    }
  }
  // CodeMirror leaves the caret before an insertion without fields.
  return hasField ? out : out + "${0}";
}

/** The snippet's text with every field replaced by its default (for previews / plain insertion). */
export function lspSnippetToPlain(snippet: string, vars: SnippetVariables = {}): string {
  return flatten(parseSnippet(snippet), vars);
}

/**
 * The snippet as plain text with where its caret goes: the start of the first tab stop
 * (`$1`, else the lowest), else `$0`, else the end. For insertion at several carets,
 * where fields cannot be edited together.
 */
export function lspSnippetToPlainWithCaret(
  snippet: string,
  vars: SnippetVariables = {},
): { text: string; caret: number } {
  let text = "";
  let best: { n: number; at: number } | null = null;
  const visit = (nodes: SnippetNode[]) => {
    for (const n of nodes) {
      if (n.t === "text") text += n.v;
      else if (n.t === "tab" || n.t === "choice") {
        const order = n.n === 0 ? Number.MAX_SAFE_INTEGER : n.n;
        if (!best || order < best.n) best = { n: order, at: text.length };
        if (n.t === "choice") text += n.options[0] ?? "";
        else if (n.children) visit(n.children);
      } else {
        const v = vars[n.name];
        if (v !== undefined) text += v;
        else if (n.children) visit(n.children);
        else text += n.name;
      }
    }
  };
  visit(parseSnippet(snippet));
  const found = best as { n: number; at: number } | null;
  return { text, caret: found ? found.at : text.length };
}

/** Standard LSP snippet variables for a file. */
export function snippetVariables(path: string, extra: SnippetVariables = {}): SnippetVariables {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  return {
    TM_FILENAME: name,
    TM_FILENAME_BASE: dot > 0 ? name.slice(0, dot) : name,
    TM_DIRECTORY: slash > 0 ? path.slice(0, slash) : "",
    TM_FILEPATH: path,
    TM_SELECTED_TEXT: "",
    CLIPBOARD: "",
    CURRENT_YEAR: String(now.getFullYear()),
    CURRENT_YEAR_SHORT: String(now.getFullYear()).slice(-2),
    CURRENT_MONTH: pad(now.getMonth() + 1),
    CURRENT_DATE: pad(now.getDate()),
    CURRENT_HOUR: pad(now.getHours()),
    CURRENT_MINUTE: pad(now.getMinutes()),
    CURRENT_SECOND: pad(now.getSeconds()),
    ...extra,
  };
}
