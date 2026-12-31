/**
 * Version catalog lookups by name, as convention plugins make them (the generated `libs.…` accessors
 * don't exist there): `extensions.getByType<VersionCatalogsExtension>().named("libs").findLibrary("x")`.
 */
import type { EditorState } from "@codemirror/state";

export interface CatalogLookup {
  section: "versions" | "libraries" | "bundles" | "plugins";
  alias: string;
  /** The alias, without its quotes. */
  from: number;
  to: number;
  /** The name the catalog is looked up by, or null when the file doesn't tell. */
  catalog: string | null;
  /** The variable or property the lookup is made on. */
  receiver: string | null;
}

const SECTIONS = { Library: "libraries", Bundle: "bundles", Version: "versions", Plugin: "plugins" } as const;

/** How far before a lookup its receiver is searched. */
const REACH = 400;

/** Whether a Kotlin, Java or Groovy source is build logic that looks up catalog entries. */
export function hasCatalogLookups(text: string): boolean {
  return /\bfind(?:Library|Bundle|Version|Plugin)\b/.test(text) && /\borg\.gradle\b/.test(text);
}

/** `text` with comments and the punctuation in strings blanked, at the same offsets. */
function codeOf(text: string): string {
  const tokens =
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?/g;
  return text.replace(tokens, (token) => token.replace(token[0] === "/" ? /[^\n]/g : /[^\w\n"']/g, " "));
}

/** Where the declaration that `from` is in ends: at a line break, unless the expression goes on. */
function declarationEnd(code: string, from: number): number {
  let depth = 0;
  let last = "";
  for (let i = from; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "(" || ch === "{") depth++;
    else if ((ch === ")" || ch === "}") && --depth < 0) return i;
    else if (!depth && ch === ";") return i;
    else if (!depth && ch === "\n") {
      const goesOn =
        /[=.:]/.test(last) ||
        /\bby\s*$/.test(code.slice(Math.max(from, i - 20), i)) ||
        /^\s*(?:\??\.|[=:{]|by\b|get\s*\()/.test(code.slice(i, i + REACH));
      if (!goesOn) return i;
    }
    if (/\S/.test(ch)) last = ch;
  }
  return code.length;
}

/**
 * The catalog `name` holds at `pos`: `val name = ….named("libs")`, also as a getter or `by lazy { … }`.
 * The closest declaration above counts, or one below (a property). A parameter hides others.
 */
function assignedCatalog(code: string, name: string, pos: number): string | null {
  const pattern = new RegExp(
    `\\b(?:val|var|def|final|VersionCatalog)\\s+(?:VersionCatalog\\s+)?(?:\\w+\\.)*${name}\\b|\\b${name}(?=\\s*:\\s*VersionCatalog\\b)`,
    "g",
  );
  const declarations = [...code.matchAll(pattern)];
  const declaration = declarations.findLast((m) => m.index < pos) ?? declarations[0];
  if (!declaration) return null;
  const from = declaration.index + declaration[0].length;
  const value = code.slice(from, declarationEnd(code, from));
  return /\bnamed\s*\(\s*(["'])(\w+)\1\s*\)/.exec(value)?.[2] ?? null;
}

/** The lookup whose alias `pos` is in or next to. */
export function catalogLookupAt(state: EditorState, pos: number): CatalogLookup | null {
  const line = state.doc.lineAt(pos);
  const call = /\bfind(Library|Bundle|Version|Plugin)\s*\(\s*(["'])([\w.-]*)/g;
  for (let m = call.exec(line.text); m; m = call.exec(line.text)) {
    const to = line.from + m.index + m[0].length;
    const alias = m[3]!;
    const from = to - alias.length;
    if (pos < from || pos > to) continue;
    // A computed name (`"lib-$name"`) names no entry.
    if (/[^\s"')]/.test(line.text[to - line.from] ?? "")) return null;
    const start = line.from + m.index;
    const code = codeOf(state.doc.toString());
    // In a comment.
    if (code[start] === " ") return null;
    const before = code.slice(Math.max(0, start - REACH), start);
    const named = /\bnamed\s*\(\s*(["'])(\w+)\1\s*\)\s*\??\.\s*$/.exec(before);
    const receiver = /(\w+)\s*(?:\(\s*\)\s*)?\??\.\s*$/.exec(before)?.[1] ?? null;
    // `pluginManager.findPlugin("java")` asks for an applied plugin.
    if (m[1] === "Plugin" && !named && (!receiver || /^(?:getP|p)lugin(?:s|Manager)$/.test(receiver))) return null;
    const catalog = named?.[2] ?? (receiver && assignedCatalog(code, receiver, start));
    return { section: SECTIONS[m[1] as keyof typeof SECTIONS], alias, from, to, catalog, receiver };
  }
  return null;
}
