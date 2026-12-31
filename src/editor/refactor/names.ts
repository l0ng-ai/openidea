/**
 * Name suggestions for Introduce Variable / Constant without a language
 * server, after IDEA: from the callee (`getUser()` → `user`), the constructed
 * type (`new StringBuilder()` → `stringBuilder`, `builder`), the accessed
 * property, the literal kind (`s`, `i`, `b`…). Purely textual; callers drop
 * names already used in the file.
 */

export type NameStyle = "camel" | "snake";

const SNAKE = new Set(["python", "ruby", "rust", "elixir", "c", "zig", "lua", "gleam"]);

function wordSet(list: string): ReadonlySet<string> {
  return new Set(list.trim().split(/\s+/));
}

export function nameStyle(language: string): NameStyle {
  return SNAKE.has(language) ? "snake" : "camel";
}

/** For languages without a list of their own, and for names whose language is not known. */
const KEYWORDS = wordSet(
  "abstract and as assert async await begin bool boolean break byte case catch char class const continue def default " +
    "defer del delete do double elif else elsif end ensure enum except export extends extern false final finally float fn " +
    "for from func function global go goto if impl import in instanceof int interface is lambda let local long loop match " +
    "mod module mut native new nil none not null of or package pass private protected public raise rescue return " +
    "self short static struct super switch synchronized then this throw throws trait true try typeof undefined " +
    "unless until use val var void volatile when where while with yield",
);

const JS_KEYWORDS =
  "arguments await break case catch class const continue debugger default delete do else enum eval export extends false " +
  "finally for function if implements import in instanceof interface let new null package private protected public " +
  "return static super switch this throw true try typeof undefined var void while with yield";
const JS = wordSet(JS_KEYWORDS);
/** `boolean` cannot name a type alias or an interface. */
const TS = wordSet(`${JS_KEYWORDS} boolean`);

/** One list for both: a C++ project's `.h` files are C to the editor. */
const C_CPP = wordSet(
  "NULL alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t char16_t char32_t class " +
    "co_await co_return co_yield compl concept const const_cast consteval constexpr constinit continue decltype default " +
    "delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long " +
    "mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public register " +
    "reinterpret_cast requires restrict return short signed sizeof static static_assert static_cast struct switch " +
    "template this thread_local throw true try typedef typeid typename typeof typeof_unqual union unsigned using " +
    "virtual void volatile wchar_t while xor xor_eq",
);

/**
 * Words the introduced variable, method or type must not be called, as each language spells them.
 * Go's include the predeclared names its code cannot do without (`nil := uuid.Nil`).
 */
const LANGUAGE_KEYWORDS: Record<string, ReadonlySet<string>> = {
  javascript: JS,
  javascriptreact: JS,
  typescript: TS,
  typescriptreact: TS,
  vue: TS,
  svelte: TS,
  java: wordSet(
    "_ abstract assert boolean break byte case catch char class const continue default do double else enum extends false " +
      "final finally float for goto if implements import instanceof int interface long native new null package private " +
      "protected public return short static strictfp super switch synchronized this throw throws transient true try var " +
      "void volatile while yield",
  ),
  kotlin: wordSet(
    "as break class continue do else false for fun if in interface is null object package return super this throw true " +
      "try typealias typeof val var when while",
  ),
  scala: wordSet(
    "abstract case catch class def do else enum export extends false final finally for forSome given if implicit import " +
      "lazy macro match new null object override package private protected return sealed super then this throw trait true " +
      "try type val var while with yield",
  ),
  groovy: wordSet(
    "abstract as assert boolean break byte case catch char class const continue def default do double else enum extends " +
      "false final finally float for goto if implements import in instanceof int interface long native new null package " +
      "private protected public return short static strictfp super switch synchronized this threadsafe throw throws trait " +
      "transient true try void volatile while",
  ),
  csharp: wordSet(
    "abstract as await base bool break byte case catch char checked class const continue decimal default delegate do " +
      "double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface " +
      "internal is lock long namespace new null object operator out override params private protected public readonly ref " +
      "return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong " +
      "unchecked unsafe ushort using virtual void volatile while",
  ),
  go: wordSet(
    "break case chan const continue default defer delete else fallthrough false for func go goto if import interface map " +
      "new nil package range return select struct switch true type var",
  ),
  rust: wordSet(
    "Self abstract as async await become box break const continue crate do dyn else enum extern false final fn for gen if " +
      "impl in let loop macro match mod move mut override priv pub ref return self static struct super trait true try " +
      "type typeof unsafe unsized use virtual where while yield",
  ),
  python: wordSet(
    "False None True and as assert async await break class continue def del elif else except finally for from global if " +
      "import in is lambda nonlocal not or pass raise return try while with yield",
  ),
  ruby: wordSet(
    "BEGIN END __ENCODING__ __FILE__ __LINE__ alias and begin break case class def do else elsif end ensure false " +
      "for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield",
  ),
  swift: wordSet(
    "Any Self as associatedtype await break case catch class continue default defer deinit do else enum extension " +
      "fallthrough false fileprivate for func guard if import in init inout internal is let nil operator precedencegroup private " +
      "protocol public repeat rethrows return self static struct subscript super switch throw throws true try typealias " +
      "var where while",
  ),
  c: C_CPP,
  cpp: C_CPP,
  lua: wordSet(
    "and break do else elseif end false for function goto if in local nil not or repeat return then true until while",
  ),
  elixir: wordSet("after and catch do else end false fn in nil not or rescue true when"),
  dart: wordSet(
    "assert await break case catch class const continue default do else enum extends false final finally for if in is new " +
      "null rethrow return super switch this throw true try var void while with yield",
  ),
  zig: wordSet(
    "addrspace align allowzero and anyerror anyframe anyopaque anytype asm async await bool break callconv catch comptime " +
      "comptime_float comptime_int const continue defer else enum errdefer error export extern false fn for if inline " +
      "isize linksection noalias noinline noreturn nosuspend null opaque or orelse packed pub resume return struct suspend " +
      "switch test threadlocal true try type undefined union unreachable usingnamespace usize var void volatile while",
  ),
};

/** Type names that are poor variable names even where the language allows them (`int := x.Int()`). */
const TYPE_NAMES = wordSet("bool boolean byte char double float int long short void");

const STRIP_PREFIXES = [
  "get",
  "to",
  "as",
  "create",
  "new",
  "make",
  "build",
  "find",
  "fetch",
  "load",
  "read",
  "compute",
  "calculate",
];
const BOOL_PREFIXES = ["is", "has", "can", "should"];

/** `getUserName` / `get_user_name` / `UserName` → `["get", "user", "name"]`. */
export function splitWords(identifier: string): string[] {
  return identifier
    .replace(/^[$@]+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

function join(words: string[], style: NameStyle | "constant"): string {
  if (style === "constant") return words.map((w) => w.toUpperCase()).join("_");
  if (style === "snake") return words.join("_");
  return words.map((w, i) => (i === 0 ? w : w[0]!.toUpperCase() + w.slice(1))).join("");
}

/** Every suffix of the word list, longest first: `[string, builder]` → `stringBuilder`, `builder`. */
function suffixes(words: string[]): string[][] {
  return words.map((_, i) => words.slice(i));
}

/** Strips one balanced bracket group ending at `end` (exclusive); returns its start or -1. */
function openingBracket(text: string, end: number, open: string, close: string): number {
  let depth = 0;
  for (let i = end - 1; i >= 0; i--) {
    const c = text[i];
    if (c === close) depth++;
    else if (c === open && --depth === 0) return i;
  }
  return -1;
}

/** Last identifier segment of a callee / member chain (`a.b::c->d` → `d`). */
function lastSegment(path: string): string | null {
  const m = /([A-Za-z_$][\w$]*)\s*$/.exec(path.replace(/::<[^>]*>\s*$/, "").replace(/<[^<>()]*>\s*$/, ""));
  return m ? m[1]! : null;
}

/** Words that end in `s` but aren't plurals, besides `-ss`, `-us` and `-sis`. */
const NOT_PLURAL = new Set(
  (
    "alias ans atlas axios axis bias canvas chaos cls cosmos debris dns gas has his https iris kubernetes news pos " +
    "postgres redis series species sys this tls yes"
  ).split(" "),
);

/** Plural endings, first match wins. */
const SINGULARS: [RegExp, string][] = [
  [/^(brownie|cache|calorie|cookie|die|genie|headache|lie|movie|niche|pie|rookie|selfie|tie|zombie)s$/, "$1"],
  [/ies$/, "y"],
  [/^(analy|cri|diagno|hypothe|parenthe|synop|synthe|the)ses$/, "$1sis"],
  [/^(ind|vert)ices$/, "$1ex"],
  [/^matrices$/, "matrix"],
  [/^quizzes$/, "quiz"],
  [/(ss|sh|ch|x)es$/, "$1"],
  [/^(alias|atlas|bias|bonus|bus|campus|canvas|census|corpus|focus|gas|lens|nexus|radius|status|virus)es$/, "$1"],
  [/^(echo|hero|potato|tomato|veto|zero)es$/, "$1"],
  [/^(cal|hal|lea|loa|shel|thie|wol)ves$/, "$1f"],
  [/^(kni|li|wi)ves$/, "$1fe"],
  [/s$/, ""],
];

function singular(word: string): string | null {
  if (word.length < 3 || /(ss|us|sis)$/.test(word) || NOT_PLURAL.has(word)) return null;
  const rule = SINGULARS.find(([plural]) => plural.test(word));
  return rule ? word.replace(rule[0], rule[1]) : null;
}

export interface SuggestInput {
  /** Syntax node kind of the expression. */
  kind: string;
  text: string;
  language: string;
  constant?: boolean;
}

/** Word lists, best first. */
function wordCandidates(kind: string, raw: string, language: string): string[][] {
  let text = raw.trim();
  // Unwrap what does not change the value's nature.
  for (;;) {
    const before = text;
    text = text
      .replace(/^(await|try[!?]?)\s+/, "")
      .replace(/(\?|!!|!)$/, "")
      .replace(/\.(unwrap|expect|unwrap_or_default|clone|to_owned)\([^()]*\)$/, "")
      .trim();
    if (text.startsWith("(") && openingBracket(text, text.length, "(", ")") === 0) text = text.slice(1, -1).trim();
    if (text === before) break;
  }

  // Literals.
  const str = /^(?:[rbuRBUfF]{0,2})(["'`])([\s\S]*)\1$/.exec(text) ?? /^@?"([\s\S]*)"$/.exec(text);
  if (
    /char/.test(kind) ||
    (/^'.'$|^'\\.'$/.test(text) &&
      ![
        "python",
        "javascript",
        "typescript",
        "javascriptreact",
        "typescriptreact",
        "ruby",
        "php",
        "lua",
        "elixir",
        "dart",
      ].includes(language))
  ) {
    return [["c"], ["ch"]];
  }
  if (/string|encapsed|template|heredoc/.test(kind) || (str && /literal|string/.test(kind))) {
    const content = str ? str[str.length - 1]! : "";
    const words = /^[A-Za-z][A-Za-z0-9 _-]{0,40}$/.test(content.trim()) ? splitWords(content.trim()) : [];
    return [...(words.length && words.length <= 3 ? [words] : []), ["s"], ["text"]];
  }
  if (/^-?\s*(\d[\d_]*|0[xXbBoO][\da-fA-F_]+)[lLuU]*$/.test(text)) return [["i"], ["value"]];
  if (/^-?\s*(\d[\d_]*)?\.?\d[\d_]*([eE][+-]?\d+)?[fFdDmM]?$/.test(text)) return [["value"], ["v"]];
  if (/^(true|false|True|False|YES|NO)$/.test(text)) return [["b"], ["flag"]];
  if (/^(null|nil|None|undefined|nullptr)$/.test(text)) return [["value"]];
  if (/^\[[\s\S]*\]$/.test(text) || /^(vec!|listOf|arrayOf|mutableListOf|List\.of|Arrays\.asList)/.test(text))
    return [["list"], ["items"]];
  if (/^\{[\s\S]*\}$/.test(text) && /object|dictionary|hash|map/.test(kind)) {
    return language === "python" ? [["data"], ["mapping"]] : [["obj"], ["data"]];
  }
  // `function_call` (Lua) and `function_call_expression` (PHP) are calls, not lambdas.
  if (/lambda|arrow|closure|function|anonymous/.test(kind) && !/call/.test(kind)) return [["fn"], ["callback"]];

  // Construction: `new Foo<T>(…)`, `Foo(…)`, `Foo::new(…)`, `&Foo { … }`.
  const ctor =
    /^new\s+([\w$.]+)/.exec(text) ??
    /^&?(?:mut\s+)?([A-Z][\w$]*)(?:::(?:new|default|from|with_\w+|create|of))?\s*(?:::<[^>]*>)?\s*[({]/.exec(text) ??
    /^([\w$.]*\.)?([A-Z][\w$]*)\.(?:of|from|valueOf|newInstance|create|getInstance)\s*\(/.exec(text);
  if (ctor) {
    const type = lastSegment(ctor[ctor.length - 1]!) ?? "";
    const words = splitWords(type).filter((w) => w !== "new");
    if (words.length) return suffixes(words);
  }

  // Calls: the last top-level argument list.
  if (text.endsWith(")")) {
    const open = openingBracket(text, text.length, "(", ")");
    if (open > 0) {
      const callee = text.slice(0, open).trim();
      const name = lastSegment(callee);
      if (name) {
        const words = splitWords(name);
        const out: string[][] = [];
        if (words.length > 1 && BOOL_PREFIXES.includes(words[0]!)) out.push(...suffixes(words.slice(1)), words);
        else if (words.length > 1 && STRIP_PREFIXES.includes(words[0]!)) out.push(...suffixes(words.slice(1)));
        else if (words.length === 1 && (STRIP_PREFIXES.includes(words[0]!) || words[0] === "new")) {
          // `map.get(k)`, `Foo.create()`: name after the receiver.
          const receiver = lastSegment(callee.slice(0, callee.length - name.length).replace(/(\.|::|->|\?\.)\s*$/, ""));
          const sing = receiver ? singular(splitWords(receiver).pop() ?? "") : null;
          if (sing) out.push([sing]);
          else if (receiver && /^[A-Z]/.test(receiver)) out.push(...suffixes(splitWords(receiver)));
          else if (!["get", "new", "to", "as"].includes(words[0]!)) out.push(words);
        } else out.push(...suffixes(words));
        out.push(["value"]);
        return out;
      }
    }
  }

  // Index access: `items[i]` → `item`.
  if (text.endsWith("]")) {
    const open = openingBracket(text, text.length, "[", "]");
    if (open > 0) {
      const base = lastSegment(text.slice(0, open));
      const last = base ? splitWords(base).pop() : undefined;
      const sing = last ? singular(last) : null;
      return [...(sing ? [[sing]] : []), ["item"], ["element"]];
    }
  }

  // Comparisons / boolean operators.
  if (
    /comparison|boolean_operator|not_operator|logical/.test(kind) ||
    /(==|!=|<=|>=|&&|\|\||\s<\s|\s>\s|\bnot\b|\band\b|\bor\b|^!)/.test(text)
  ) {
    if (!/[=!]~|=>/.test(text)) return [["b"], ["flag"]];
  }

  // Member access / plain identifiers: `a.b.userName` → `userName`, `name`.
  const member = /(?:^|\.|::|->|\?\.)\s*\$?([A-Za-z_][\w]*)$/.exec(text);
  if (member && !/[\s+\-*/%^|&(),]/.test(text.replace(/\s*(\.|::|->|\?\.)\s*/g, "."))) {
    const words = splitWords(member[1]!);
    if (words.length > 1 && STRIP_PREFIXES.includes(words[0]!)) return [...suffixes(words.slice(1)), ["value"]];
    return [...suffixes(words), ["value"]];
  }
  if (/^["'`]/.test(text) || /\+\s*["'`]|["'`]\s*\+/.test(text)) return [["s"], ["text"]];
  return [["value"]];
}

/**
 * Suggested names, best first and distinct; at least one. Keywords and
 * non-identifiers are dropped. `constant` gives UPPER_SNAKE_CASE.
 */
export function suggestNames(input: SuggestInput): string[] {
  const style = input.constant ? "constant" : nameStyle(input.language);
  const out: string[] = [];
  for (const words of wordCandidates(input.kind, input.text, input.language)) {
    if (!words.length) continue;
    const name = join(words, style);
    if (!isIdentifier(name) || TYPE_NAMES.has(name) || isKeyword(name, input.language) || out.includes(name)) continue;
    out.push(name);
  }
  if (!out.length) out.push(input.constant ? "VALUE" : "value");
  return out;
}

export function isIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/** Whether `name` is reserved in `language`; without one, in any of the common languages. */
export function isKeyword(name: string, language?: string): boolean {
  const own = language === undefined ? undefined : LANGUAGE_KEYWORDS[language];
  return own ? own.has(name) : KEYWORDS.has(name.toLowerCase());
}

/**
 * Drops names `taken` reports as used; when every suggestion is taken, numbers
 * the first one (`user1`, `user2`…).
 */
export async function uniqueNames(names: string[], taken: (name: string) => Promise<boolean>): Promise<string[]> {
  const used = await Promise.all(names.map((n) => taken(n).catch(() => true)));
  const free = names.filter((_, i) => !used[i]);
  if (free.length) return free;
  const base = names[0]!;
  for (let i = 1; i < 100; i++) {
    const n = `${base}${i}`;
    // oxlint-disable-next-line no-await-in-loop -- numbered names are tried in order; stop at the first free one
    if (!(await taken(n).catch(() => true))) return [n];
  }
  return [base];
}
