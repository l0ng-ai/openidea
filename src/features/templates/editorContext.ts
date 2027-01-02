/**
 * Facts about the caret position used by template variables: enclosing
 * class / function names, comment tokens, whether the caret is inside a
 * string or comment. Syntax tree first, text scanning as a fallback.
 */
import { language as languageFacet, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { untitledTitle } from "@/platform/virtualDocs";
import { C_LANGS, TS_LANGS } from "./live/builtins";
import { camelCase, decapitalize, snakeCase, type TemplateFunctions } from "./live/model";

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

const CLASS_NODE =
  /^(Class|Interface|Struct|Enum|Trait|Impl|Object|Record|Type)(Declaration|Definition|Item|Spec|Decl)?$/;
const FUNC_NODE = /^(Function|Method|Constructor|Fun)(Declaration|Definition|Item|Decl)$/;
const NAME_NODE =
  /^(VariableDefinition|VariableName|TypeIdentifier|TypeDefinition|Definition|DefName|BoundIdentifier|PropertyDefinition|PropertyName|Identifier|Name|TypeName|FieldName)$/;

function nodeName(state: EditorState, node: SyntaxNode, kind: "class" | "func"): string | null {
  const names: string[] = [];
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (/Body|Block|ParamList|Parameters|ArgList/.test(c.name)) break;
    if (NAME_NODE.test(c.name)) names.push(state.sliceDoc(c.from, c.to));
  }
  if (!names.length) return null;
  // `impl Trait for Type` names the type.
  return kind === "class" && /^Impl/.test(node.name) ? names[names.length - 1]! : names[0]!;
}

function scanBack(text: string, re: RegExp): string | null {
  let last: string | null = null;
  for (const m of text.matchAll(re)) last = m[m.length - 1] ?? null;
  return last;
}

export function enclosingName(state: EditorState, pos: number, kind: "class" | "func"): string {
  const re = kind === "class" ? CLASS_NODE : FUNC_NODE;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (re.test(n.name)) {
      const name = nodeName(state, n, kind);
      if (name) return name;
    }
  }
  const before = state.sliceDoc(Math.max(0, pos - 20000), pos);
  const found =
    kind === "class"
      ? scanBack(
          before,
          /\b(?:class|interface|struct|enum|trait|object|record|impl(?:<[^>\n]*>)?(?:\s+[\w:<>]+\s+for)?)\s+([A-Za-z_$][\w$]*)/g,
        )
      : scanBack(before, /\b(?:fn|def|func|function|fun)\s+(?:\([^)\n]*\)\s*)?([A-Za-z_$][\w$]*)\s*[(<]/g);
  return found ?? "";
}

// The document node is never one, even when named so (PHP's `Template`).
const COMMENT_OR_STRING = /Comment|String|Docstring|Template|Char(acter)?Literal|RawString/i;

export function inCommentOrString(state: EditorState, pos: number): boolean {
  const cpp = state.facet(languageFacet)?.name === "cpp";
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (
      !n.type.isTop &&
      COMMENT_OR_STRING.test(n.name) &&
      // `template <class T> …` and `a<b>`, not a template string.
      !(cpp && n.name.startsWith("Template")) &&
      n.from < pos &&
      (n.to > pos || !/String|Literal/.test(n.name))
    ) {
      // Directly after a closed string the caret is outside it.
      if (/String|Literal/i.test(n.name) && n.to === pos) return false;
      return true;
    }
  }
  return false;
}

export function inComment(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent)
    if (/Comment/i.test(n.name) && n.from < pos) return true;
  return false;
}

export function commentTokens(
  state: EditorState,
  pos: number,
): { line?: string; block?: { open: string; close: string } } {
  const data = state.languageDataAt<{ line?: string; block?: { open: string; close: string } }>("commentTokens", pos);
  return data[0] ?? {};
}

const STOP_WORDS = new Set([
  "get",
  "new",
  "iter",
  "into_iter",
  "iter_mut",
  "clone",
  "unwrap",
  "expect",
  "to_string",
  "to_owned",
  "as_ref",
  "collect",
  "await",
  "toString",
  "valueOf",
  "build",
  "of",
  "static_cast",
  "dynamic_cast",
  "const_cast",
  "reinterpret_cast",
]);

/** Where a variable can't be read in its own initializer; Rust, Go and Kotlin still see the outer one there. */
const HIDES_ITSELF = new Set([...C_LANGS, ...TS_LANGS, "python", "java", "csharp", "zig"]);

const STRING = /`(?:[^`\\]|\\[^])*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;

/** Whether `expr` uses `name` itself, not a member, an argument label or a word in a string. */
function usesName(expr: string, name: string, language: string): boolean {
  const cFamily = C_LANGS.includes(language);
  const ts = TS_LANGS.includes(language);
  // `...user` and `0..user` use it, `a.user`, `A::user` and C's `a->user` don't. Java looks methods up apart from variables.
  const uses = new RegExp(
    `(?:^|[^\\w$.:>]|\\.\\.|[^:]:|${cFamily ? "[^-]>" : ">"})${name.replace(/\$/g, "\\$&")}(?![\\w$]${language === "java" ? "|\\s*\\(" : ""})`,
  );
  if (cFamily) return uses.test(expr);
  // Strings that may interpolate the name; one with quotes inside its braces comes in pieces.
  const interpolated: string[] = [];
  let code = expr.replace(STRING, (s) => {
    if (ts ? s.startsWith("`") : language === "python" || language === "csharp")
      if (/[{}]/.test(s)) interpolated.push(s);
    return '""';
  });
  if (ts || language === "csharp") code = code.replace(/([{(,]\s*)[\w$]+(?=\s*:(?!:))/g, "$1");
  if (language === "python") code = code.replace(/([(,]\s*)\w+(?=\s*=(?!=))/g, "$1");
  return uses.test(code) || interpolated.some((s) => uses.test(s));
}

/**
 * Variable name for an expression, IDEA-style: `getUserName()` → `userName`,
 * `items.iter()` → `iter`, `new ArrayList<>()` → `arrayList`.
 */
export function suggestVariableName(expr: string, language: string, fallback = "value"): string {
  const snake = language === "rust" || language === "python";
  const cFamily = C_LANGS.includes(language);
  const php = language === "php";
  // An initializer (C# `new Person { Name = n }`, C++ `Point{x, y}`) doesn't name the value.
  let source = language === "csharp" || cFamily ? expr.replace(/\{[^]*\}/, "") : expr;
  // `std::map<int, std::vector<int>>`
  if (cFamily) while (/<[^<>]*>/.test(source)) source = source.replace(/<[^<>]*>/g, "");
  if (php) source = source.replace(STRING, "").replace(/\$/g, "");
  const cleaned = source
    .replace(/<[^<>()]*>/g, "")
    .replace(/\((?:[^()]|\([^()]*\))*\)|\[(?:[^[\]])*\]/g, "")
    .replace(/[?!&*]/g, "");
  const parts = cleaned.split(php ? /\.|::|->|\\|\s+/ : /\.|::|->|\s+/).filter((p) => /^[A-Za-z_$][\w$]*$/.test(p));
  let word = parts[parts.length - 1] ?? "";
  if (word === "new" || !word) word = parts[parts.length - 2] ?? "";
  const m = /^(get|is|has|to|as)([A-Z_].*)$/.exec(word);
  if (m) word = m[2]!.replace(/^_/, "");
  if (STOP_WORDS.has(word)) word = parts[parts.length - 2] ?? "";
  // C, C++ and PHP code uses either style: `get_name()` → `name`, `make_unique()` stays as it is.
  const asSnake = snake || ((cFamily || php) && word.includes("_"));
  const name = asSnake ? snakeCase(word) : decapitalize(/^[A-Z]/.test(word) ? word : camelCase(word) || word);
  // `const user = user(id)`: the new name hides the function in its own initializer.
  const taken = (n: string) => {
    // `$class` is a name like any other; `$user = $user["id"]` loses the variable it reads.
    if (php) return n === "this" || new RegExp(`\\$${n}(?!\\w)`).test(expr);
    return (
      KEYWORDS.has(n) ||
      LANGUAGE_KEYWORDS[language]?.has(n) ||
      (language === "zig" && /^[iuf]\d+$/.test(n)) ||
      (HIDES_ITSELF.has(language) && usesName(expr, n, language))
    );
  };
  let free = name;
  if (!name || /^\d/.test(name)) {
    if (!taken("value")) return fallback;
    free = "result";
  }
  while (taken(free)) free += asSnake ? "_value" : "Value";
  return free;
}

/** Keywords that are ordinary names elsewhere (Go `db.Select()`, C# `args.Object`). */
const LANGUAGE_KEYWORDS: Record<string, ReadonlySet<string>> = {
  ...Object.fromEntries(
    C_LANGS.map((l) => [
      l,
      new Set(
        (
          "alignas alignof and asm auto bool catch char concept consteval constexpr constinit decltype delete " +
          "double explicit export extern float friend goto inline int long mutable namespace noexcept not nullptr " +
          "operator or private protected public register requires restrict short signed sizeof static template " +
          "throw typedef typeid typename union unsigned using virtual void volatile xor"
        ).split(" "),
      ),
    ]),
  ),
  ...Object.fromEntries(
    TS_LANGS.map((l) => [
      l,
      new Set(
        (
          "arguments await debugger delete eval export extends finally function implements instanceof interface " +
          "private protected public static throw typeof void with yield"
        ).split(" "),
      ),
    ]),
  ),
  python: new Set(
    "and assert async await del elif except finally from global lambda nonlocal not or pass raise with yield".split(
      " ",
    ),
  ),
  rust: new Set(
    (
      "abstract async await become box crate do dyn extern final gen macro mod move mut override priv pub ref static " +
      "typeof unsafe unsized use virtual where yield"
    ).split(" "),
  ),
  java: new Set(
    (
      "abstract assert boolean byte char double extends final finally float goto implements instanceof int interface " +
      "long native private protected public short static strictfp synchronized throw throws transient void volatile"
    ).split(" "),
  ),
  kotlin: new Set(["fun", "interface", "object", "throw", "typealias", "typeof", "when"]),
  zig: new Set(
    (
      "addrspace align allowzero and anyerror anyframe anyopaque anytype asm async await bool callconv comptime defer " +
      "errdefer error export extern inline isize linksection noalias noinline noreturn nosuspend opaque or orelse " +
      "packed pub resume suspend test threadlocal undefined union unreachable usize usingnamespace void volatile"
    ).split(" "),
  ),
  go: new Set(["chan", "defer", "fallthrough", "go", "goto", "interface", "map", "range", "select"]),
  csharp: new Set(
    (
      "abstract base bool byte char checked decimal delegate double event explicit extern finally fixed float foreach " +
      "goto implicit int interface internal lock long namespace object operator out override params private protected " +
      "public readonly ref sbyte sealed short sizeof stackalloc static string throw typeof uint ulong unchecked unsafe " +
      "ushort using virtual void volatile"
    ).split(" "),
  ),
};

const KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "return",
  "class",
  "fn",
  "let",
  "const",
  "var",
  "val",
  "def",
  "func",
  "type",
  "match",
  "in",
  "is",
  "as",
  "new",
  "this",
  "self",
  "super",
  "import",
  "package",
  "struct",
  "enum",
  "impl",
  "trait",
  "loop",
  "break",
  "continue",
  "true",
  "false",
  "null",
  "nil",
  "None",
  "default",
  "switch",
  "case",
  "try",
  "catch",
]);

export interface TemplateEnvInput {
  state: EditorState;
  pos: number;
  path: string;
  language: string;
  clipboard?: string;
  user?: string;
  /** Postfix expression, for `suggestVariableName()` / `expressionText()`. */
  expression?: string;
}

/** The first of `names` not used as a variable (`$item`) by `expr`, the loops around `pos` or the function's parameters. */
function unusedVariable(state: EditorState, pos: number, expr: string, names: string[]): string {
  let used = expr;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    const head = /^(?:For|Foreach|While)Statement$/.test(n.name)
      ? (n.getChild("ForSpec") ?? n.getChild("ParenthesizedExpression"))
      : n.getChild("ParamList");
    if (head && head.from < pos) used += ` ${state.sliceDoc(head.from, head.to)}`;
  }
  const free = (n: string) => !new RegExp(`\\$${n}(?!\\w)`).test(used);
  const found = names.find(free);
  if (found) return found;
  let i = 2;
  while (!free(`${names.at(-1)}${i}`)) i++;
  return `${names.at(-1)}${i}`;
}

/** Variable functions bound to an editor position. */
export function templateFunctions(input: TemplateEnvInput): TemplateFunctions {
  const { state, pos, language } = input;
  const path = untitledTitle(input.path);
  const file = path.slice(path.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  const tokens = () => commentTokens(state, pos);
  return {
    className: () => enclosingName(state, pos, "class"),
    methodName: () => enclosingName(state, pos, "func"),
    functionName: () => enclosingName(state, pos, "func"),
    fileName: () => file,
    fileNameWithoutExtension: () => (dot > 0 ? file.slice(0, dot) : file),
    filePath: () => path,
    user: () => input.user ?? "",
    clipboard: () => input.clipboard ?? "",
    suggestVariableName: () => suggestVariableName(input.expression ?? "", language, ""),
    unusedVariable: (...names) => unusedVariable(state, pos, input.expression ?? "", names),
    expressionText: () => input.expression ?? "",
    commentStart: () => {
      if (inComment(state, pos)) return "";
      const t = tokens();
      return t.line ? `${t.line} ` : t.block ? `${t.block.open} ` : "// ";
    },
    commentEnd: () => {
      if (inComment(state, pos)) return "";
      const t = tokens();
      return !t.line && t.block ? ` ${t.block.close}` : "";
    },
    lineCommentStart: () => tokens().line ?? "//",
  };
}
