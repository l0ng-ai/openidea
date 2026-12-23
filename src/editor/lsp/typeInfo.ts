/**
 * View › Expression Type Info (⌃⇧P): the type of the symbol / expression at
 * the caret, taken from the language server's hover (its signature code
 * block), shown in a small popup.
 */
import type { EditorView } from "@codemirror/view";
import type { Markup } from "@/bindings";
import { docOf, reportLspError } from "./lsp";
import { requestHover } from "./hover";
import { rangeToOffsets } from "./positions";
import { showHint } from "./hint";
import { caretAnchor, openPopup } from "./popupStore";

export interface TypeInfo {
  /** The type, or the whole signature when no type can be split off. */
  text: string;
  /** Fence language of the hover's code block, if any. */
  language: string | null;
}

const FENCE = /```([\w+#-]*)[^\n]*\n([\s\S]*?)```/g;
/** A lone module / package path (rust-analyzer's first hover block). */
const PATH_ONLY = /^[\w$]+(?:(?:::|\.)[\w$]+)*$/;
const MODIFIERS =
  "(?:let|const|var|val|mut|static|readonly|export|declare|public|private|protected|internal|final|ref)";
/** `(local var) x: T`, `let mut x: T`, `(property) a.b?: T`, `x: T`. */
const COLON_TYPED = new RegExp(`^(?:\\([\\w ]+\\)\\s*)?(?:${MODIFIERS}\\s+)*[\\w$.]+\\??\\s*:\\s*([\\s\\S]+)$`);
/** Go: `var x int`, `field x string`, `const x untyped int`. */
const GO_TYPED = /^(?:var|field|const)\s+[\w$]+\s+([\s\S]+?)(?:\s*=.*)?$/;

/** Hover fence languages whose signatures are C-family: `[modifiers] Type name(params) [suffixes]`. */
const C_FAMILY: Readonly<Record<string, "java" | "csharp" | "cpp">> = {
  java: "java",
  csharp: "csharp",
  cs: "csharp",
  "c#": "csharp",
  c: "cpp",
  cpp: "cpp",
  "c++": "cpp",
  "objective-c": "cpp",
  "objective-cpp": "cpp",
  objc: "cpp",
  "obj-c": "cpp",
};
type CKind = "java" | "csharp" | "cpp";

const JAVA_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "static",
  "final",
  "abstract",
  "synchronized",
  "native",
  "transient",
  "volatile",
  "strictfp",
  "default",
  "sealed",
  "non-sealed",
  "open",
]);
const CSHARP_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "static",
  "readonly",
  "const",
  "volatile",
  "virtual",
  "override",
  "abstract",
  "sealed",
  "extern",
  "unsafe",
  "async",
  "partial",
  "new",
  "required",
  "file",
  "event",
  "ref",
  "scoped",
]);
/** C/C++ storage and function specifiers; `const`/`volatile` stay part of the type (`const char *`). */
const CPP_MODIFIERS = new Set([
  "static",
  "extern",
  "inline",
  "constexpr",
  "consteval",
  "constinit",
  "mutable",
  "register",
  "thread_local",
  "virtual",
  "explicit",
  "friend",
  "__inline",
  "__forceinline",
  "__inline__",
]);
const ALL_MODIFIERS = new Set([...JAVA_MODIFIERS, ...CSHARP_MODIFIERS, ...CPP_MODIFIERS]);

/** Words that are never a type on their own (`class Foo`, `return x`). */
const NOT_A_TYPE = new Set([
  "class",
  "interface",
  "enum",
  "record",
  "struct",
  "union",
  "namespace",
  "package",
  "import",
  "using",
  "typedef",
  "template",
  "type",
  "module",
  "def",
  "fun",
  "function",
  "val",
  "var",
  "let",
  "return",
  "if",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "new",
  "throw",
  "operator",
  "implicit",
  "explicit",
]);
/** Identifiers before a `(` that name a suffix expression, not a function. */
const NOT_A_FUNCTION_NAME = new Set([
  "noexcept",
  "throw",
  "throws",
  "decltype",
  "alignas",
  "sizeof",
  "new",
  "where",
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
]);
/** Leading `(method)`, `(property)`, `(local variable)` style kind tags some servers put before a signature. */
const KIND_TAG =
  /^\((?:method|property|field|event|constructor|local variable|parameter|variable|class|struct|enum|interface|delegate|namespace|module|extension)\)\s*/i;

/** Strips leading annotations / attributes that hover signatures may carry. */
function stripAttributes(s: string, kind: CKind): string {
  let out = s;
  if (kind === "java") out = out.replace(/^(?:@[\w$.]+\s*(?:\([^)]*\))?\s*)+/, "");
  else if (kind === "csharp") out = out.replace(/^(?:\[[^[\]]*\]\s*)+/, "");
  else
    out = out
      .replace(/^(?:\[\[[^\]]*\]\]\s*)+/, "")
      .replace(/^(?:__declspec\s*\([^)]*\)\s*|__attribute__?\s*\(\(.*?\)\)\s*)+/, "");
  return out.trimStart();
}

function stripModifiers(s: string, kind: CKind): string {
  const mods = kind === "java" ? JAVA_MODIFIERS : kind === "csharp" ? CSHARP_MODIFIERS : CPP_MODIFIERS;
  let rest = s;
  for (;;) {
    const m = /^([\w$-]+)\s+/.exec(rest);
    if (!m || !mods.has(m[1]!)) break;
    rest = rest.slice(m[0].length).trimStart();
  }
  return rest;
}

/** `<T extends Foo> T get()` → `T get()`: a leading generic method type-parameter list. */
function stripTypeParameters(s: string): string {
  if (!s.startsWith("<")) return s;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "<") depth++;
    else if (c === ">") {
      depth--;
      if (depth === 0) return s.slice(i + 1).trimStart();
    }
  }
  return s;
}

interface Group {
  open: number;
  close: number;
}

/**
 * Balanced `(...)` groups at nesting depth 0, skipping anything inside `<...>`, `[...]`
 * and nested parentheses (so `Map<K, V>` commas, `int[]` brackets and lambdas don't split).
 */
function topLevelParenGroups(s: string): Group[] {
  const groups: Group[] = [];
  let depth = 0;
  let open = -1;
  let angle = 0;
  let bracket = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "<") {
      angle++;
      continue;
    }
    if (c === ">" && angle > 0) {
      angle--;
      continue;
    }
    if (angle > 0) continue;
    if (c === "[") {
      bracket++;
      continue;
    }
    if (c === "]" && bracket > 0) {
      bracket--;
      continue;
    }
    if (bracket > 0) continue;
    if (c === "(") {
      if (depth === 0) open = i;
      depth++;
    } else if (c === ")" && depth > 0) {
      depth--;
      if (depth === 0) groups.push({ open, close: i });
    }
  }
  return groups;
}

/** First index at nesting depth 0 where `test` holds, or -1. */
function topLevelIndex(s: string, test: (c: string) => boolean): number {
  let angle = 0;
  let bracket = 0;
  let paren = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (angle > 0) continue;
    else if (c === "[") bracket++;
    else if (c === "]" && bracket > 0) bracket--;
    else if (bracket > 0) continue;
    else if (c === "(") paren++;
    else if (c === ")" && paren > 0) paren--;
    else if (paren === 0 && test(c)) return i;
  }
  return -1;
}

function cutAt(s: string, chars: string): string {
  const at = topLevelIndex(s, (c) => chars.includes(c));
  return at < 0 ? s : s.slice(0, at);
}

/** Last path-qualified identifier: `bar`, `Foo.Bar`, `std::vector`. */
const QUALIFIED_NAME = /((?:[A-Za-z_$][\w$]*(?:::|\.))*[A-Za-z_$][\w$]*)$/;

/** Brackets of a type expression are balanced (`std::function<void(int)>`, `(int, string)`). */
function balancedType(t: string): boolean {
  let paren = 0;
  let angle = 0;
  let bracket = 0;
  for (const c of t) {
    if (c === "(") paren++;
    else if (c === ")") {
      if (--paren < 0) return false;
    } else if (c === "<") angle++;
    else if (c === ">") {
      if (angle > 0) angle--;
    } else if (c === "[") bracket++;
    else if (c === "]") {
      if (--bracket < 0) return false;
    }
  }
  return paren === 0 && angle === 0 && bracket === 0;
}

/** A plausible type expression (not empty, not a declaration keyword, no statement punctuation). */
function plausibleType(type: string): boolean {
  const t = type.trim();
  if (!t) return false;
  if (/[=;{}]/.test(t)) return false;
  if (t.endsWith(".") || t.endsWith("::")) return false;
  if (!balancedType(t)) return false;
  const words = t.split(/[\s,*&?]+/).filter(Boolean);
  if (!words.length) return false;
  if (words.every((w) => NOT_A_TYPE.has(w) || ALL_MODIFIERS.has(w))) return false;
  return true;
}

/** `std::vector<int> foo(int a) const` → `std::vector<int>`; fields/variables likewise. */
function cFamilyType(signature: string, kind: CKind): string | null {
  let s = signature.replace(KIND_TAG, "");
  s = stripAttributes(s, kind);
  s = stripModifiers(s, kind);
  if (kind === "cpp") s = s.replace(/^template\s*</, "<");
  s = stripTypeParameters(s);

  const groups = topLevelParenGroups(s);
  for (const g of groups) {
    const before = s.slice(0, g.open).trimEnd();
    const inner = s.slice(g.open + 1, g.close).trimStart();
    if (inner.startsWith("*") || inner.startsWith("^")) return null; // function pointer / lambda
    const named = QUALIFIED_NAME.exec(before);
    if (!named) continue;
    const name = named[1]!;
    if (NOT_A_FUNCTION_NAME.has(name)) continue;
    const prefix = before.slice(0, before.length - name.length).trimEnd();
    if (/[=;{}]/.test(prefix)) continue; // `int x = foo()`: not a declaration header
    if (/\boperator\b/.test(prefix)) continue;
    const after = s.slice(g.close + 1).trim();
    if (kind === "cpp" && after.startsWith("->")) {
      const trailing = after
        .slice(2)
        .split(/\s+(?:noexcept|override|final|requires)\b|[;{=]/)[0]!
        .trim();
      if (plausibleType(trailing)) return trailing;
    }
    if (plausibleType(prefix)) return prefix;
    if (!prefix) {
      // A constructor has no return type: show the class name (`Foo::Foo` → `Foo`).
      const simple = name.split(/::|\./).pop()!;
      if (/^[A-Z_$]/.test(simple)) return simple;
    }
    return null;
  }

  // Not a function: a field, property or variable declaration.
  let rest = s;
  const brace = rest.indexOf("{");
  if (brace >= 0) rest = rest.slice(0, brace).trimEnd(); // C# `string Name { get; set; }`
  rest = cutAt(rest, "=,;").trimEnd();
  let arraySuffix = "";
  const arrays = /(\s*\[\s*\])+$/.exec(rest);
  if (arrays) {
    arraySuffix = arrays[0]!.replace(/\s+/g, "");
    rest = rest.slice(0, arrays.index).trimEnd();
  }
  const named = QUALIFIED_NAME.exec(rest);
  if (!named) return null;
  const name = named[1]!;
  const type = rest.slice(0, rest.length - name.length).trimEnd();
  const full = plausibleType(type) ? type + arraySuffix : "";
  return full || null;
}

/** Signature → type for variables / properties / parameters; other signatures as they are. */
export function typeFromSignature(signature: string, language?: string | null): string {
  const sig = signature.replace(/\s+/g, " ").trim();
  const kind = language ? C_FAMILY[language.toLowerCase()] : undefined;
  if (kind) {
    const type = cFamilyType(sig, kind);
    if (type) return type;
  }
  const colon = COLON_TYPED.exec(sig);
  if (colon) return colon[1]!.replace(/\s=(?!>)\s[\s\S]*$/, "").trim();
  const go = GO_TYPED.exec(sig);
  if (go) return go[1]!.trim();
  return sig;
}

/** Extracts the type shown by Expression Type Info from hover markup, or null. */
export function extractTypeInfo(m: Markup | null | undefined): TypeInfo | null {
  if (!m || !m.value.trim()) return null;
  if (m.kind !== "markdown") {
    const first = m.value.split(/\r?\n/).find((l) => l.trim());
    return first ? { text: typeFromSignature(first), language: null } : null;
  }
  const blocks = [...m.value.matchAll(FENCE)]
    .map((b) => ({ language: b[1] || null, code: b[2]!.trim() }))
    .filter((b) => b.code);
  const block = blocks.find((b) => !PATH_ONLY.test(b.code)) ?? blocks[0];
  if (block) return { text: typeFromSignature(block.code, block.language), language: block.language };
  const inline = /`([^`]+)`/.exec(m.value);
  return inline ? { text: typeFromSignature(inline[1]!), language: null } : null;
}

export async function expressionTypeInfo(view: EditorView) {
  const pos = view.state.selection.main.head;
  try {
    const hover = await requestHover(view, pos);
    const info = extractTypeInfo(hover?.contents);
    if (!hover || !info) {
      showHint(view, "No type information found");
      return;
    }
    const language = info.language ?? docOf(view)?.uiMode ?? "";
    openPopup({
      kind: "doc",
      anchor: caretAnchor(view, hover.range ? rangeToOffsets(view.state.doc, hover.range).from : pos),
      entries: [
        {
          markup: { kind: "markdown", value: `\`\`\`${language}\n${info.text}\n\`\`\`` },
          language: docOf(view)?.uiMode ?? null,
        },
      ],
      index: 0,
      themeClasses: view.themeClasses,
    });
  } catch (e) {
    reportLspError(view, e, true);
  }
}
