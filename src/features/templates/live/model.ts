/**
 * Live template model (IDEA syntax) and expansion to CodeMirror snippets.
 *
 * Body syntax: `$NAME$` variables (repeated occurrences are linked), `$END$`
 * (final caret), `$SELECTION$` (the text being surrounded), `$$` (a literal
 * dollar). Leading tabs in body lines are indent units relative to the line
 * the template is expanded on.
 *
 * Variables may carry an expression: string literals, references to other
 * variables and calls such as `className()`, `capitalize(fileNameWithoutExtension())`,
 * `date("yyyy-MM-dd")`, `suggestVariableName()` or `complete()`.
 */
import { escapeFieldBraces, escapeSnippetText, VERBATIM_BREAK } from "@/editor/core/cm/snippetBraces";

export interface TemplateVariable {
  name: string;
  expression?: string;
  /** Used when the expression is empty or yields nothing. */
  defaultValue?: string;
  /** Don't stop at the variable when the expression produced a value. */
  skipIfDefined?: boolean;
  /** Keep every line of the value, and with `skipIfDefined` don't stop at an empty one either. */
  verbatim?: boolean;
}

export interface LiveTemplate {
  /** Read-only contribution, withdrawn with its plugin. */
  pluginOrigin?: string;
  id: string;
  /** Settings grouping, e.g. "Rust", "Surround". */
  group: string;
  abbrev: string;
  description: string;
  body: string;
  /** Language ids (`rust`, `typescript`…), `any`, or finer contexts (`python-statement`…). */
  contexts: string[];
  variables?: TemplateVariable[];
  enabled?: boolean;
  /** `code` (default) skips strings and comments; `any` expands everywhere. */
  scope?: "code" | "any";
}

export type Segment = { t: "text"; v: string } | { t: "var"; name: string } | { t: "end" } | { t: "selection" };

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseBody(body: string): Segment[] {
  const out: Segment[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ t: "text", v: text });
    text = "";
  };
  let i = 0;
  while (i < body.length) {
    const c = body[i]!;
    if (c !== "$") {
      text += c;
      i++;
      continue;
    }
    if (body[i + 1] === "$") {
      text += "$";
      i += 2;
      continue;
    }
    const close = body.indexOf("$", i + 1);
    const name = close > 0 ? body.slice(i + 1, close) : "";
    if (!VAR_NAME.test(name)) {
      text += c;
      i++;
      continue;
    }
    flush();
    if (name === "END") out.push({ t: "end" });
    else if (name === "SELECTION") out.push({ t: "selection" });
    else out.push({ t: "var", name });
    i = close + 1;
  }
  flush();
  return out;
}

/** Variable names in order of first appearance (excluding END / SELECTION). */
export function bodyVariables(body: string): string[] {
  const seen: string[] = [];
  for (const s of parseBody(body)) if (s.t === "var" && !seen.includes(s.name)) seen.push(s.name);
  return seen;
}

export const usesSelection = (body: string) => parseBody(body).some((s) => s.t === "selection");

// ---------------------------------------------------------------------------
// Expressions

type Expr = { k: "str"; v: string } | { k: "ref"; name: string } | { k: "call"; fn: string; args: Expr[] };

export function parseExpression(src: string): Expr | null {
  let i = 0;
  const ws = () => {
    while (i < src.length && /\s/.test(src[i]!)) i++;
  };
  const parse = (): Expr | null => {
    ws();
    const c = src[i];
    if (c === '"' || c === "'") {
      const q = c;
      let v = "";
      i++;
      while (i < src.length && src[i] !== q) {
        if (src[i] === "\\" && i + 1 < src.length) i++;
        v += src[i++];
      }
      if (src[i] !== q) return null;
      i++;
      return { k: "str", v };
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (!m) return null;
    i += m[0].length;
    ws();
    if (src[i] !== "(") return { k: "ref", name: m[0] };
    i++;
    const args: Expr[] = [];
    ws();
    if (src[i] === ")") {
      i++;
      return { k: "call", fn: m[0], args };
    }
    for (;;) {
      const a = parse();
      if (!a) return null;
      args.push(a);
      ws();
      if (src[i] === ",") {
        i++;
        continue;
      }
      if (src[i] === ")") {
        i++;
        return { k: "call", fn: m[0], args };
      }
      return null;
    }
  };
  const e = parse();
  ws();
  return e && i === src.length ? e : null;
}

/** Functions available to variable expressions; return `""` when unknown. */
export type TemplateFunctions = Record<string, (...args: string[]) => string>;

// Letters of any script are word characters: `战车DaPo` is `战车`, `Da`, `Po`.
const words = (s: string): string[] =>
  s
    .replace(/([\p{Ll}\p{Lo}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Already a PascalCase name: starts with an upper-case or uncased letter (`APIClient`, `战车DaPo`), no separators. */
export const isPascalName = (s: string) => /^[\p{Lu}\p{Lo}][\p{L}\p{N}]*$/u.test(s);

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const decapitalize = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
export const camelCase = (s: string) =>
  words(s)
    .map((w, i) => (i ? capitalize(w.toLowerCase()) : w.toLowerCase()))
    .join("");
export const pascalCase = (s: string) => capitalize(camelCase(s));
/** A component / class name from a file name: kept when already PascalCase (`APIClient`), prefixed when it starts with a digit. */
export const componentName = (s: string) => {
  const name = isPascalName(s) ? s : pascalCase(s);
  return /^[0-9]/.test(name) ? `Component${name}` : name;
};
export const snakeCase = (s: string) =>
  words(s)
    .map((w) => w.toLowerCase())
    .join("_");
export const kebabCase = (s: string) =>
  words(s)
    .map((w) => w.toLowerCase())
    .join("-");

/**
 * `SimpleDateFormat` patterns, as IDEA's `date()` / `time()` take them: a run of one letter is one
 * field, its length the minimum number of digits (or, for `M` and `E`, short or long text), `'…'`
 * is literal text and `''` a quote. Letters without a field here (week fields, zone name) stay as written.
 */
export function formatDate(d: Date, format?: string): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  if (!format) return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hours = d.getHours();
  const offset = (iso: number) => {
    const minutes = -d.getTimezoneOffset();
    if (iso && !minutes) return "Z";
    const sign = minutes < 0 ? "-" : "+";
    const hh = pad(Math.floor(Math.abs(minutes) / 60));
    const mm = pad(Math.abs(minutes) % 60);
    return iso === 1 ? sign + hh : sign + hh + (iso === 3 ? ":" : "") + mm;
  };
  const field = (letter: string, n: number): string | null => {
    switch (letter) {
      case "y":
        return n === 2 ? pad(d.getFullYear() % 100) : pad(d.getFullYear(), n);
      case "G":
        return d.getFullYear() > 0 ? "AD" : "BC";
      case "M":
      case "L":
        if (n >= 3) return d.toLocaleString("en", { month: n === 3 ? "short" : "long" });
        return pad(d.getMonth() + 1, n);
      case "d":
        return pad(d.getDate(), n);
      case "D":
        return pad(
          (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(d.getFullYear(), 0, 1)) / 86_400_000 + 1,
          n,
        );
      case "E":
        return d.toLocaleString("en", { weekday: n >= 4 ? "long" : "short" });
      case "u":
        return pad(d.getDay() || 7, n);
      case "a":
        return hours < 12 ? "AM" : "PM";
      case "H":
        return pad(hours, n);
      case "k":
        return pad(hours || 24, n);
      case "K":
        return pad(hours % 12, n);
      case "h":
        return pad(hours % 12 || 12, n);
      case "m":
        return pad(d.getMinutes(), n);
      case "s":
        return pad(d.getSeconds(), n);
      case "S":
        return pad(d.getMilliseconds(), n);
      case "Z":
        return offset(0);
      case "X":
        return offset(Math.min(n, 3));
      default:
        return null;
    }
  };
  // An unclosed quote runs to the end of the pattern.
  return format.replace(/''|'((?:[^']|'')*)'?|([A-Za-z])\2*/g, (t, quoted?: string, letter?: string) =>
    letter ? (field(letter, t.length) ?? t) : quoted === undefined ? "'" : quoted.replaceAll("''", "'"),
  );
}

/**
 * Java's `String.replaceAll` (IDEA's `regularExpression()`): in the replacement `$n` and `${name}`
 * insert groups and `\` quotes the next character. Throws on an invalid pattern or replacement.
 */
function replaceAll(text: string, pattern: string, replacement: string): string {
  // Java's leading inline flags (`(?i)`), which JavaScript only takes as RegExp flags.
  const inline = /^\(\?([ims]+)\)/.exec(pattern);
  const re = new RegExp(inline ? pattern.slice(inline[0].length) : pattern, `g${inline?.[1] ?? ""}`);
  return text.replace(re, (...match: unknown[]) => {
    const named = typeof match.at(-1) === "object" ? (match.pop() as Record<string, string | undefined>) : undefined;
    const groups = match.slice(0, -2) as (string | undefined)[];
    let out = "";
    for (let i = 0; i < replacement.length; i++) {
      const c = replacement[i]!;
      if (c === "\\") {
        if (++i === replacement.length) throw new Error("character to be escaped is missing");
        out += replacement[i];
      } else if (c !== "$") {
        out += c;
      } else if (replacement[i + 1] === "{") {
        const end = replacement.indexOf("}", i);
        const name = end < 0 ? "" : replacement.slice(i + 2, end);
        if (!named || !(name in named)) throw new Error(`no group ${name}`);
        out += named[name] ?? "";
        i = end;
      } else {
        // Java takes further digits only while they still name an existing group.
        let n = Number.parseInt(replacement[i + 1] ?? "", 10);
        if (!(n < groups.length)) throw new Error("no such group");
        for (i++; /\d/.test(replacement[i + 1] ?? "") && n * 10 + Number(replacement[i + 1]) < groups.length; i++)
          n = n * 10 + Number(replacement[i + 1]);
        out += groups[n] ?? "";
      }
    }
    return out;
  });
}

/** IntelliJ's `StringUtil.isPrintableUnicode`, for one UTF-16 code unit. */
const NOT_PRINTABLE = /^[\p{Cn}\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\uFE00-\uFE0F]$/u;
const STRING_ESCAPES: Record<string, string> = {
  "\b": "b",
  "\t": "t",
  "\n": "n",
  "\f": "f",
  "\r": "r",
  "\\": "\\",
  '"': '"',
};

/** IDEA's `escapeString()`: the text as the body of a Java string literal. */
function escapeString(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c in STRING_ESCAPES) out += `\\${STRING_ESCAPES[c]}`;
    else if (NOT_PRINTABLE.test(c)) out += `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
    else out += c;
  }
  return out;
}

const PURE_FUNCTIONS: TemplateFunctions = {
  capitalize,
  decapitalize,
  camelCase,
  pascalCase,
  componentName,
  snakeCase,
  lowercaseAndDash: kebabCase,
  kebabCase,
  capitalizeAndUnderscore: (s) => snakeCase(s).toUpperCase(),
  upperCase: (s) => s.toUpperCase(),
  lowerCase: (s) => s.toLowerCase(),
  concat: (...a) => a.join(""),
  substringBefore: (s, d) => (d && s.includes(d) ? s.slice(0, s.indexOf(d)) : s),
  regularExpression: (...a) => (a.length === 3 ? replaceAll(a[0]!, a[1]!, a[2]!) : ""),
  // IDEA lower-cases each part and drops a part that does not start with a letter or digit.
  underscoresToCamelCase: (s) =>
    s
      .split("_")
      .map((w, i) => (i === 0 ? w.toLowerCase() : /^[\p{L}\p{Nd}]/u.test(w) ? capitalize(w.toLowerCase()) : ""))
      .join(""),
  // Words as `snakeCase` splits them, for any script; their case is kept.
  spaceSeparated: (s) =>
    s
      .replace(/([\p{Ll}\p{Nd}])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
      .split(/[^\p{L}\p{Nd}]+/u)
      .filter(Boolean)
      .join(" "),
  spacesToUnderscores: (s) => s.replaceAll(" ", "_"),
  underscoresToSpaces: (s) => s.replaceAll("_", " "),
  firstWord: (s) => s.split(" ", 1)[0]!,
  escapeString,
  date: (f) => formatDate(new Date(), f || undefined),
  time: (f) => formatDate(new Date(), f || "HH:mm"),
  // Interactive helpers: no value, the field stays a plain tab stop.
  complete: () => "",
  completeSmart: () => "",
  // IDEA's database macros: the editor completes the object / columns at the field.
  dbObjectName: () => "",
  dbColumns: () => "",
  showParameterInfo: () => "",
  enum: (...a) => a[0] ?? "",
  firstNonEmpty: (...a) => a.find(Boolean) ?? "",
};

export function evaluateExpression(src: string, fns: TemplateFunctions, values: Record<string, string> = {}): string {
  const e = parseExpression(src.trim());
  if (!e) return "";
  const ev = (x: Expr): string => {
    if (x.k === "str") return x.v;
    if (x.k === "ref") return values[x.name] ?? "";
    const f = fns[x.fn] ?? PURE_FUNCTIONS[x.fn];
    if (!f) return "";
    try {
      return f(...x.args.map(ev)) ?? "";
    } catch {
      return "";
    }
  };
  return ev(e);
}

/** Functions bound to the editor by `templateFunctions` rather than the pure evaluator. */
const EDITOR_FUNCTIONS = new Set([
  "className",
  "methodName",
  "functionName",
  "fileName",
  "fileNameWithoutExtension",
  "filePath",
  "user",
  "clipboard",
  "suggestVariableName",
  "expressionText",
  "commentStart",
  "commentEnd",
  "lineCommentStart",
]);

/** Calls the evaluator cannot run without an editor binding; an invalid expression is returned verbatim. */
export function unsupportedExpressionFunctions(src: string): string[] {
  const expression = parseExpression(src.trim());
  if (!expression) return [src];
  const unsupported: string[] = [];
  const walk = (e: Expr) => {
    if (e.k !== "call") return;
    if (!(e.fn in PURE_FUNCTIONS) && !EDITOR_FUNCTIONS.has(e.fn)) unsupported.push(e.fn);
    e.args.forEach(walk);
  };
  walk(expression);
  return [...new Set(unsupported)];
}

/** Function names an expression calls (to fetch e.g. the clipboard only when needed). */
export function calledFunctions(src: string): string[] {
  const out: string[] = [];
  const walk = (x: Expr | null) => {
    if (x?.k !== "call") return;
    out.push(x.fn);
    x.args.forEach(walk);
  };
  walk(parseExpression(src.trim()));
  return out;
}

// ---------------------------------------------------------------------------
// Expansion

export interface ExpansionEnv {
  fns?: TemplateFunctions;
  /**
   * Text for `$SELECTION$`; its first line is expected to start at its indentation.
   * What follows a `VERBATIM_BREAK` is not re-indented.
   */
  selection?: string;
  /** Indentation of the selection's first line in the document (stripped from later lines). */
  selectionIndent?: string;
  /** Variables with fixed values (e.g. postfix `$EXPR$`); inserted as plain text, `VERBATIM_BREAK`s as above. */
  predefined?: Record<string, string>;
}

export interface Expansion {
  /** Snippet template for `applySnippet`. */
  snippet: string;
  /** Variable names of the editable fields, in tab order. */
  fields: string[];
  /** The first tab stop asks for completion (`complete()`). */
  completeFirst: boolean;
  /** Per tab stop, in order: whether it asks for completion. */
  completing: boolean[];
  /** Plain-text result with fields at their default values (for previews/tests). */
  preview: string;
}

/** Field defaults cannot contain line breaks in CodeMirror snippets: the first line stays, without braces. */
const fieldDefault = (s: string) => {
  const line = s.replace(/\r?\n[\s\S]*$/, "");
  return line === s ? escapeFieldBraces(s) : line.replace(/[{}]/g, "");
};

/** The lines of `text` without the indentation they share, `indent` being the first line's. */
export function dedentSelection(text: string, indent: string | undefined): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const rest = lines.slice(1).filter((l) => l.trim());
  let strip = indent ?? null;
  if (strip === null || rest.some((l) => !l.startsWith(strip!))) {
    const common = rest.length ? rest.map((l) => /^[ \t]*/.exec(l)![0]).reduce((a, b) => commonPrefix(a, b)) : "";
    strip = strip !== null ? commonPrefix(strip, common) : common;
  }
  return lines.map((l, i) => (i === 0 ? l.trimStart() : l.startsWith(strip!) ? l.slice(strip!.length) : l.trimStart()));
}

/** A template body that inserts `text` as is: dedented like `$SELECTION$`, `$` escaped. */
export function bodyFromText(text: string, indent?: string): string {
  return dedentSelection(text, indent).join("\n").replaceAll("$", "$$$$");
}

function commonPrefix(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.slice(0, i);
}

/** Expressions whose field is filled through completion. */
const COMPLETING = /\b(complete|completeSmart|dbObjectName|dbColumns)\(\)/;

/** Converts a template to a CodeMirror snippet with linked fields and a final caret. */
export function expandTemplate(t: Pick<LiveTemplate, "body" | "variables">, env: ExpansionEnv = {}): Expansion {
  const segments = parseBody(t.body);
  const fns = env.fns ?? {};
  const predefined = env.predefined ?? {};
  const declared = new Map((t.variables ?? []).map((v) => [v.name, v]));

  // Tab order: declared variables first (IDEA's order), then by appearance.
  const order: string[] = [];
  for (const v of t.variables ?? []) if (segments.some((s) => s.t === "var" && s.name === v.name)) order.push(v.name);
  for (const s of segments) if (s.t === "var" && !order.includes(s.name)) order.push(s.name);

  // Expressions see the text itself.
  const values = Object.fromEntries(
    Object.entries(predefined).map(([name, value]) => [name, value.replaceAll(VERBATIM_BREAK, "\n")]),
  );
  const stops = new Map<string, number>();
  const completing: boolean[] = [];
  for (const name of order) {
    if (name in predefined) continue;
    const v = declared.get(name);
    let value = v?.expression ? evaluateExpression(v.expression, fns, values) : "";
    if (!value && v?.defaultValue)
      value = evaluateExpression(v.defaultValue, fns, values) || v.defaultValue.replace(/^"|"$/g, "");
    values[name] = value;
    if (v?.skipIfDefined && (value || v.verbatim)) continue;
    stops.set(name, stops.size + 1);
    completing.push(!!v?.expression && !v.verbatim && COMPLETING.test(v.expression));
  }

  let snippet = "";
  let preview = "";
  let hasEnd = false;
  /** The body's line up to the segment, a `$` for each placeholder. */
  let bodyLine = "";
  for (const s of segments) {
    if (s.t === "text") {
      snippet += escapeSnippetText(s.v);
      preview += s.v;
    } else if (s.t === "end") {
      if (!hasEnd) snippet += "${0}";
      hasEnd = true;
    } else if (s.t === "selection") {
      const sel = env.selection ?? "";
      const indent = /^[ \t]*/.exec(bodyLine)![0];
      const lines = dedentSelection(sel, env.selectionIndent);
      const joined = lines.map((l, i) => (i === 0 ? l : indent + l)).join("\n");
      snippet += escapeSnippetText(joined);
      preview += joined;
    } else {
      const value = predefined[s.name] ?? values[s.name] ?? "";
      const stop = stops.get(s.name);
      if (stop === undefined) {
        snippet += escapeSnippetText(value);
      } else if (value.endsWith("\\") || (declared.get(s.name)?.verbatim && /[\r\n]/.test(value))) {
        // A field holds one line, and a final backslash would escape its brace: the text follows it.
        snippet += `\${${stop}}${escapeSnippetText(value)}`;
      } else {
        const d = fieldDefault(value);
        snippet += d ? `\${${stop}:${d}}` : `\${${stop}}`;
      }
      preview += value;
    }
    bodyLine = s.t === "text" ? (bodyLine + s.v).replace(/^[\s\S]*\n/, "") : `${bodyLine}$`;
  }
  if (!hasEnd) snippet += "${0}";
  return { snippet, fields: [...stops.keys()], completeFirst: completing[0] ?? false, completing, preview };
}

/**
 * Templates applicable to a language, optionally inside strings/comments.
 * `contexts`: finer contexts the editor reports at the caret (`sql-statement`…).
 */
export function applicableTemplates(
  templates: readonly LiveTemplate[],
  language: string,
  opts: { inCommentOrString?: boolean; contexts?: readonly string[] } = {},
): LiveTemplate[] {
  const extra = opts.contexts ?? [];
  return templates.filter(
    (t) =>
      t.enabled !== false &&
      t.contexts.some((c) => c === "any" || c === language || extra.includes(c)) &&
      !(opts.inCommentOrString && (t.scope ?? "code") === "code"),
  );
}
