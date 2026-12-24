/** JNI name mangling and caret detection for Java `native` methods and their
 * `Java_<mangled-name>` C/C++ implementations. No IDE/IPC dependencies here so
 * the rules can be tested directly. */
import { javaLanguage } from "@codemirror/lang-java";
import type { SyntaxNode, Tree } from "@lezer/common";

const TYPE_DECLARATIONS = new Set([
  "ClassDeclaration",
  "InterfaceDeclaration",
  "EnumDeclaration",
  "RecordDeclaration",
  "AnnotationTypeDeclaration",
]);

export interface NativeMethodHit {
  name: string;
  from: number;
  to: number;
  /** Fully qualified Java name; nested classes are joined with `$`. */
  fqn: string;
}

export interface JniSymbolHit {
  symbol: string;
  from: number;
  to: number;
}

/** `Java_pkg_Class_method`, with `_` → `_1`, `;` → `_2`, `[` → `_3`,
 * `$` (nested class) → `_00024` and each non-ASCII UTF-16 unit → `_0xxxx`. */
export function mangleJni(fqn: string): string {
  let out = "";
  for (let i = 0; i < fqn.length; i++) {
    const ch = fqn[i]!;
    if (ch === "." || ch === "/") out += "_";
    else if (ch === "_") out += "_1";
    else if (ch === ";") out += "_2";
    else if (ch === "[") out += "_3";
    else if (ch === "$") out += "_00024";
    else if (ch.charCodeAt(0) > 127) out += `_0${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `Java_${out}`;
}

/** What an overloaded native method has after its name: `__` and its mangled argument types, none for `f()`.
 * A type starts with an uppercase letter or `[` (`_3`); `__0` and `__1` start a name, e.g. `Class__065b9`. */
const OVERLOAD_SUFFIX = String.raw`__(?:[A-Z_]\w*)?`;
const OVERLOAD_SUFFIX_RE = new RegExp(`${OVERLOAD_SUFFIX}$`);

/** Regex source for the implementations of a {@link mangleJni} name, those of its overloads included. */
export function jniImplementations(symbol: string): string {
  return String.raw`\b${symbol}(?:${OVERLOAD_SUFFIX})?\b`;
}

/** Reverse of {@link mangleJni}; drops the overload signature suffix (`__...`). */
export function unmangleJni(symbol: string): { fqn: string; method: string } | null {
  if (!symbol.startsWith("Java_")) return null;
  const rest = symbol.slice("Java_".length).replace(OVERLOAD_SUFFIX_RE, "");
  let out = "";
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (ch !== "_") {
      out += ch;
      continue;
    }
    const escape = rest[i + 1];
    if (escape === "1" || escape === "2" || escape === "3") {
      out += escape === "1" ? "_" : escape === "2" ? ";" : "[";
      i++;
    } else if (escape === "0") {
      const hex = rest.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCharCode(Number.parseInt(hex, 16));
      i += 5;
    } else {
      out += ".";
    }
  }
  const split = out.lastIndexOf(".");
  if (split <= 0 || split === out.length - 1) return null;
  return { fqn: out.slice(0, split), method: out.slice(split + 1) };
}

/** Callers that keep several editors open should cache this per immutable Text. */
export function parseJava(text: string): Tree {
  return javaLanguage.parser.parse(text);
}

function containsKind(node: SyntaxNode | null, name: string): boolean {
  for (let at = node; at; at = at.parent) if (at.name === name) return true;
  return false;
}

function declaredName(text: string, node: SyntaxNode): string {
  const name = node.getChild("Definition") ?? node.getChild("Identifier");
  return name ? text.slice(name.from, name.to).replace(/\s+/g, "") : "";
}

/** The `native` method declaration covering `offset`, if the caret is on its name. */
export function javaNativeAt(text: string, offset: number, tree?: Tree): NativeMethodHit | null {
  const parsed = tree ?? parseJava(text);
  let node: SyntaxNode | null = parsed.resolveInner(offset, -1);
  if (!containsKind(node, "MethodDeclaration")) node = parsed.resolveInner(offset, 1);
  while (node && node.name !== "MethodDeclaration") node = node.parent;
  if (!node || !node.getChild("Modifiers")?.getChild("native")) return null;
  const name = node.getChild("Definition");
  if (!name || offset < name.from || offset > name.to) return null;
  const types: string[] = [];
  for (let at: SyntaxNode | null = node.parent; at; at = at.parent) {
    if (TYPE_DECLARATIONS.has(at.name)) {
      const type = declaredName(text, at);
      if (type) types.unshift(type);
    }
  }
  if (!types.length) return null;
  const pkgNode = parsed.topNode.getChild("PackageDeclaration");
  const pkgName = pkgNode ? (pkgNode.getChild("ScopedIdentifier") ?? pkgNode.getChild("Identifier")) : null;
  const pkg = pkgName ? text.slice(pkgName.from, pkgName.to).replace(/\s+/g, "") : "";
  const method = text.slice(name.from, name.to);
  return {
    name: method,
    from: name.from,
    to: name.to,
    fqn: [pkg, types.join("$"), method].filter(Boolean).join("."),
  };
}

/** All `Java_...` names in a document that start a function call/definition. */
export function scanJniSymbols(text: string): JniSymbolHit[] {
  const out: JniSymbolHit[] = [];
  for (const match of text.matchAll(/Java_[A-Za-z0-9_]+/g)) {
    const from = match.index ?? 0;
    const to = from + match[0].length;
    if (text.slice(to).replace(/^\s+/, "").startsWith("(")) {
      out.push({ symbol: match[0], from, to });
    }
  }
  return out;
}

/** The `Java_...` function name covering `offset`, only when it starts a function. */
export function jniSymbolAt(text: string, offset: number, symbols?: readonly JniSymbolHit[]): JniSymbolHit | null {
  return (symbols ?? scanJniSymbols(text)).find((hit) => offset >= hit.from && offset < hit.to) ?? null;
}
