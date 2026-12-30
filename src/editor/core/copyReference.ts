/**
 * Edit › Copy Reference (⌥⇧⌘C): with the caret on a declaration's name, its
 * fully qualified name, built from the file's outline and the language's module
 * conventions; a configuration key in `.properties` and YAML (`server.port`); a
 * property's path in JSON (`servers[0].port`);
 * anywhere else `path:line`, as in IDEA.
 */
import { writeClipboardText } from "@/platform/clipboard";
import { charAround } from "@/platform/codePoints";

export interface ReferenceInput {
  /** Backend language id (`java`, `rust`…). */
  language: string;
  path: string;
  /** Project root, for project-relative paths and module names. */
  root: string | null;
  text: string;
  /** Names of the outline symbols down to the one named at the caret, outermost first; empty off a name. */
  chain: string[];
  /** 0-based caret line. */
  line: number;
}

export function copyReferenceToClipboard(reference: Promise<string>): Promise<void> {
  return reference.then(writeClipboardText);
}

/** Position inside a selected identifier or the identifier under the caret. */
export function referenceOffset(text: string, from: number, to: number): number | null {
  if (from !== to) return /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(text.slice(from, to)) ? from : null;
  return /[\p{L}\p{N}_$]/u.test(charAround(text, from)) ? from : null;
}

export function relativePath(path: string, root: string | null): string {
  return root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
}

const stem = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};

/** `impl Display for Foo<T>` → `Foo`; generic arguments dropped. */
export function rustImplType(name: string): string {
  const m = /^impl(?:<[^>]*>)?\s+(?:.*?\s+for\s+)?(.+)$/.exec(name);
  const type = (m ? m[1]! : name).trim();
  return type.replace(/<.*$/, "").replace(/^&(mut\s+)?/, "");
}

/** `crate::a::b` for `src/a/b.rs` (or `src/a/b/mod.rs`); `crate` for lib.rs / main.rs. */
export function rustModulePath(path: string): string {
  const src = path.lastIndexOf("/src/");
  const rel = src >= 0 ? path.slice(src + 5) : path.slice(path.lastIndexOf("/") + 1);
  const parts = rel.replace(/\.rs$/, "").split("/");
  const last = parts[parts.length - 1];
  if (last === "mod" || ((last === "lib" || last === "main") && parts.length === 1)) parts.pop();
  return ["crate", ...parts].join("::");
}

/** Dotted Python module path relative to the project (a leading `src/` dropped, `__init__` folded). */
export function pythonModulePath(path: string, root: string | null): string {
  const parts = relativePath(path, root)
    .replace(/\.pyi?$/, "")
    .split("/");
  const src = parts.lastIndexOf("src");
  if (src >= 0 && src < parts.length - 1) parts.splice(0, src + 1);
  if (parts[parts.length - 1] === "__init__") parts.pop();
  return parts.join(".");
}

/** Comments (`#` ones are PHP's, but for its `#[` attributes), and quoted text, which may contain their markers. */
const COMMENT_OR_QUOTED = /\/\*[\s\S]*?\*\/|(?:\/\/|#(?!\[))[^\n]*|(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g;

/** What `re` captures outside comments, whose text may read like a package clause. */
const declared = (text: string, re: RegExp) =>
  re.exec(text.replace(COMMENT_OR_QUOTED, (match, quote) => (quote ? match : "")))?.[1] ?? null;

/** A package clause; a segment that is a keyword or has spaces is in backticks (Kotlin, Scala). */
const JVM_PACKAGE = /^\s*package\s+((?:[\p{L}\p{M}\p{N}_$.]|`[^`\r\n]+`)+)/mu;

/** The file's package as the JVM names it, without backticks. */
const jvmPackage = (text: string) => declared(text, JVM_PACKAGE)?.replaceAll("`", "") ?? null;

/** `method(int, String)` → `method`: a language server may bake the signature into a callable's name; IDEA's reference is the bare name. */
export function declaredName(item: { name: string; kind: string }): string {
  const n = item.name;
  if (!["function", "method", "constructor"].includes(item.kind)) return n;
  const paren = n.indexOf("(");
  return paren > 0 ? n.slice(0, paren).trim() : n;
}

/** `pkg.Outer.Inner#member` (the last symbol is the member unless the caret is on a type's name), as IDEA's Copy Reference. */
function jvmReference(pkg: string | null, chain: string[]): string {
  const [type, ...rest] = chain;
  const typePath = [pkg, type].filter(Boolean).join(".");
  return rest.length ? `${[typePath, ...rest.slice(0, -1)].join(".")}#${rest[rest.length - 1]}` : typePath;
}

/** `\App\Http\Controller::action`: the fully qualified class (or function) name, then its member (PhpStorm). */
function phpReference(namespace: string | null, chain: string[]): string {
  const [first, ...members] = chain;
  const name = `\\${[namespace?.replace(/^\\+|\\+$/g, ""), first].filter(Boolean).join("\\")}`;
  return [name, ...members].join("::");
}

const PROPERTIES_ESCAPES: Record<string, string> = { t: "\t", n: "\n", r: "\r", f: "\f" };

/** `text` up to an unescaped character `ends` accepts, escapes resolved; null with a malformed `\uXXXX`. */
function unescapeProperties(text: string, ends?: RegExp): { text: string; length: number } | null {
  let out = "";
  let i = 0;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") {
      const next = text[++i];
      if (next === undefined) break;
      if (next === "u") {
        const hex = text.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else out += PROPERTIES_ESCAPES[next] ?? next;
      continue;
    }
    if (ends?.test(c)) break;
    out += c;
  }
  return { text: out, length: i };
}

/** A `.properties` entry, escapes resolved; `value` is null with a malformed `\uXXXX` in it. */
export interface PropertiesEntry {
  key: string;
  value: string | null;
}

/**
 * The `.properties` entry on `line` (`task.pool.corePoolSize = 8`); null on a comment or blank line,
 * or with a malformed `\uXXXX` in the key (which `java.util.Properties` rejects).
 */
export function propertiesEntry(line: string): PropertiesEntry | null {
  const text = line.replace(/^[ \t\f]+/, "");
  if (!text || text[0] === "#" || text[0] === "!") return null;
  const key = unescapeProperties(text, /[=: \t\f]/);
  if (!key) return null;
  const value = text.slice(key.length).replace(/^[ \t\f]*[=:]?[ \t\f]*/, "");
  return { key: key.text, value: unescapeProperties(value)?.text ?? null };
}

/** The key of the `.properties` entry on `line`. */
export function propertiesKey(line: string): string | null {
  return propertiesEntry(line)?.key || null;
}

/** An odd run of trailing backslashes continues the entry on the next line. */
export function continues(line: string): boolean {
  let n = 0;
  while (n < line.length && line[line.length - 1 - n] === "\\") n++;
  return n % 2 === 1;
}

export type Lines = { readonly lines: number; line(n: number): { text: string } };

/**
 * The `.properties` entry covering 1-based line `at` of `doc`, which starts on an earlier
 * line when that one ends in a continuation backslash (as `java.util.Properties` reads the file).
 */
export function propertiesEntryAt(doc: Lines, at: number): PropertiesEntry | null {
  // Whether a line is a comment depends on whether it continues an entry, so read from a line that can't.
  let first = at;
  while (first > 1 && continues(doc.line(first - 1).text)) first--;
  let logical: string | null = null;
  for (let n = first; n <= doc.lines; n++) {
    let text = doc.line(n).text;
    if (logical === null && /^[ \t\f]*[#!]/.test(text)) {
      if (n >= at) return null;
      continue;
    }
    if (logical !== null) text = text.replace(/^[ \t\f]+/, "");
    const more = n < doc.lines && continues(text);
    logical = (logical ?? "") + (more ? text.slice(0, -1) : text);
    if (more) continue;
    if (n >= at) return propertiesEntry(logical);
    logical = null;
  }
  return null;
}

/** The key of the `.properties` entry covering 1-based line `at` of `doc`. */
export function propertiesKeyAt(doc: Lines, at: number): string | null {
  return propertiesEntryAt(doc, at)?.key || null;
}

const JSON_LANGUAGES = ["json", "jsonc"];
export const isJsonLanguage = (language: string) => JSON_LANGUAGES.includes(language);
export const JSON_WHEN = JSON_LANGUAGES.map((id) => `editorLangId == ${id}`).join(" || ");

/** Property names and array indices from the root of a JSON document down to a value. */
export type JsonPath = (string | number)[];

const JSON_TOKEN = /\s+|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|["'{}[\]:,]|[^\s"'{}[\]:,/]+|\//g;
const COLON_NEXT = /\s*:/y;

/** The end of the string that opens at `from`, at the latest the end of its line. */
function jsonStringEnd(text: string, from: number): number {
  for (let i = from + 1; i < text.length; i++) {
    if (text[i] === "\n") return i;
    if (text[i] === text[from]) return i + 1;
    if (text[i] === "\\" && text[i + 1] !== "\n") i++;
  }
  return text.length;
}

function jsonName(token: string): string {
  try {
    if (token[0] === '"') return JSON.parse(token) as string;
  } catch {
    // An unclosed string or a bad escape: the name as written.
  }
  return token.replace(/^(["'])(.*?)\1?$/, "$2");
}

/**
 * The property or array element at `offset`: on its name or value, or right after its comma at a
 * line end; between entries, the object or array around them. Empty at the root. Allows comments,
 * JSON5 names and a document that is still being typed.
 */
export function jsonPathAt(text: string, offset: number): JsonPath {
  const open: { array: boolean; index: number; step: string | number | null; done: boolean }[] = [];
  const path = () => open.flatMap((o) => o.step ?? []);
  for (let from = 0, to = 0; from <= offset && from < text.length; from = to) {
    JSON_TOKEN.lastIndex = from;
    const first = JSON_TOKEN.exec(text)![0];
    const quoted = first === '"' || first === "'";
    to = quoted ? jsonStringEnd(text, from) : from + first.length;
    const token = quoted ? text.slice(from, to) : first;
    const parent = open.at(-1);
    if (/^[\s/]/.test(token)) {
      if (parent?.done && token.slice(0, offset - from).includes("\n")) parent.step = null;
    } else if (token === ",") {
      if (offset < to || (offset === to && /^\s?$/.test(text.slice(to, to + 1)))) return path();
      if (parent) Object.assign(parent, { index: parent.index + 1, step: null, done: false });
    } else if (token === "}" || token === "]") {
      open.pop();
      if (offset <= to) return path();
    } else if (token !== ":") {
      if (parent?.array) parent.step = parent.index;
      const opens = token === "{" || token === "[";
      COLON_NEXT.lastIndex = to;
      // A name follows an entry; before a colon, it also ends an entry that has no value yet.
      const name = parent && !parent.array && !opens && (parent.step === null || parent.done || COLON_NEXT.test(text));
      if (name) parent.step = jsonName(token);
      if (parent) parent.done = !name;
      if (offset < to || (offset === to && !opens)) return path();
      if (opens) open.push({ array: token === "[", index: 0, step: null, done: false });
    }
  }
  return path();
}

/** `servers[0].port`; `$[0].port` when the root is an array, as in IDEA. */
export function jsonReference(path: JsonPath): string {
  const text = path.map((step) => (typeof step === "number" ? `[${step}]` : `.${step}`)).join("");
  return typeof path[0] === "number" ? `$${text}` : text.slice(1);
}

/** `/servers/0/port` (RFC 6901). */
export function jsonPointer(path: JsonPath): string {
  return path.map((step) => `/${String(step).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

export function qualifiedReference(r: ReferenceInput): string {
  const fallback = `${relativePath(r.path, r.root)}:${r.line + 1}`;
  const chain = r.chain.filter(Boolean);
  if (!chain.length) return fallback;
  switch (r.language) {
    case "java":
    case "groovy":
    case "kotlin":
    case "scala":
      return jvmReference(jvmPackage(r.text), chain);
    case "csharp":
      return chain.join(".");
    case "rust":
      return [rustModulePath(r.path), ...chain.map((n) => (n.startsWith("impl") ? rustImplType(n) : n))].join("::");
    case "python":
      return [pythonModulePath(r.path, r.root), ...chain].join(".");
    case "go": {
      const pkg = declared(r.text, /^\s*package\s+([\p{L}\p{N}_]+)/mu) ?? stem(r.path);
      return [pkg, ...chain].join(".");
    }
    case "cpp":
    case "c":
    case "objective-cpp":
      return chain.join("::");
    case "php":
      return phpReference(declared(r.text, /^\s*namespace\s+([\p{L}\p{M}\p{N}_\\]+)\s*[;{]/mu), chain);
    // The configuration key, as Spring's `@Value("${server.port}")` names it (IDEA's YAML plugin).
    case "yaml":
      return chain.join(".");
    default:
      return `${relativePath(r.path, r.root)}:${chain.join(".")}`;
  }
}
