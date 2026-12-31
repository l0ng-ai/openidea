/**
 * Minitest::Spec's `describe` / `it` blocks. Minitest makes a class of every group, named by the descriptions
 * down to it (`Cart::#add`), and a method of every example (`test_0001_adds an item`). The number counts the
 * examples as they are defined, so names are matched by a regexp.
 */

/** A description as written, and the regexp source matching what it is at run time. */
export interface SpecName {
  text: string;
  source: string;
}

/**
 * Text as a regexp source of word characters and escapes, which neither Minitest (`/…/`) nor a shell reads
 * differently, and which Ruby matches in any locale (outside UTF-8 it reads the argument as bytes).
 * JavaScript needs the `u` flag for it.
 */
export const rubyRegexpSource = (text: string) =>
  text.replace(/[^\w:#]/gu, (c) => {
    const code = c.codePointAt(0)!;
    const hex = code.toString(16);
    if (code > 0xffff) return `\\u{${hex}}`;
    return code > 0x7f ? `\\u${hex.padStart(4, "0")}` : `\\x${hex.padStart(2, "0")}`;
  });

// An interpolation with braces of its own (`#{list.map { … }}`) is not read.
const DOUBLE_QUOTED = /"((?:#\{[^{}]*\}|\\.|[^"\\#]|#(?!\{))+)"/y;
const DOUBLE_QUOTED_PART =
  /(#\{[^{}]*\}|\\(?:u\{[^}]*\}|u[\da-fA-F]{4}|x[\da-fA-F]{1,2}|[0-7]{1,3}|[a-zA-Z]))|\\(.)|([^\\#]+|#)/g;
const SINGLE_QUOTED = /'((?:\\.|[^'\\])+)'/y;
const SYMBOL = /:([^\s:,(){}"']+)/y;
const CONSTANT = /(::)?((?:[A-Z]\w*::)*([A-Z]\w*))(?![\w.:([])/y;
/** `API_NAME` holds a value, whose text the group is named by. */
const VALUE_CONSTANT = /^[A-Z\d]+_[A-Z\d_]*$/;

/** The text of a double-quoted string; interpolations and escapes such as `\t` match anything. */
function doubleQuoted(literal: string): SpecName | null {
  let text = "";
  let source = "";
  let fixed = "";
  for (const [part, runtime, escaped, plain] of literal.matchAll(DOUBLE_QUOTED_PART)) {
    const known = escaped ?? plain ?? "";
    text += runtime === undefined ? known : part;
    source += runtime === undefined ? rubyRegexpSource(known) : "[\\s\\S]*";
    fixed += known;
  }
  // An interpolation with no word around it would match every name.
  return text === fixed || /[\w\u0080-\uffff]/.test(fixed) ? { text, source } : null;
}

/** What may precede a class name: `Cart` inside `module Shop` is `Shop::Cart`, and after `include Shop` too. */
function namespaceSource(modules: string[]): string {
  if (!modules.length) return "(?:[A-Z]\\w*::)*";
  return `(?:${modules.map((_, i) => `${modules.slice(0, modules.length - i).join("::")}::`).join("|")})?`;
}

/** Reads one description at `at`: a string, a symbol or a class, looked up in the `modules` around it. */
function description(line: string, at: number, modules: string[] = []): (SpecName & { end: number }) | null {
  const read = (re: RegExp) => {
    re.lastIndex = at;
    return re.exec(line);
  };
  const literal = (text: string) => ({ text, source: rubyRegexpSource(text) });
  let m: RegExpExecArray | null;
  let name: SpecName | null = null;
  if ((m = read(DOUBLE_QUOTED))) name = doubleQuoted(m[1]!);
  else if ((m = read(SINGLE_QUOTED))) name = literal(m[1]!.replace(/\\(['\\])/g, "$1"));
  else if ((m = read(SYMBOL))) name = literal(m[1]!);
  else if ((m = read(CONSTANT)) && !VALUE_CONSTANT.test(m[3]!))
    name = { text: m[2]!, source: (m[1] ? "" : namespaceSource(modules)) + m[2]! };
  return m && name && { ...name, end: at + m[0].length };
}

/**
 * The group a line opens (`context` is a common alias of `describe`); `name` is null when its description is
 * only known at run time. `modules` are the modules around it, outermost first.
 */
export function specGroup(line: string, modules: string[]): { name: SpecName | null } | null {
  const head = /^\s*([A-Z][\w:]*\.)?(?:describe|context)(?:\s*\(\s*|\s+)(?=[^\s=])/.exec(line);
  if (!head) return null;
  // `describe` is a private method: with a receiver it is another framework's (`RSpec.describe`).
  if (head[1]) return { name: null };
  const names: SpecName[] = [];
  let at = head[0].length;
  for (;;) {
    const name = description(line, at, modules);
    if (!name) return { name: null };
    names.push(name);
    const next = /^\s*(?:(,\s*)|\)?\s*(?:do\b|\{))/.exec(line.slice(name.end));
    if (!next) return { name: null };
    if (!next[1]) break;
    at = name.end + next[0].length;
  }
  return { name: { text: names.map((n) => n.text).join("::"), source: names.map((n) => n.source).join("::") } };
}

/** An example: its description, and the regexp source of its method's name. */
export type SpecExample = Pick<SpecName, "text"> & { method: string };

/**
 * The example (`it "…"`, `specify "…"`) a line declares, or "unnamed" when it can only run with its group
 * (`it { … }`, `it name do`). In a group, also `def test_x` and Rails' `test "…"`, which is
 * `test_adds_an_item` as in a class, or an `it` with the minitest-spec-rails gem.
 */
export function specExample(line: string, inGroup: boolean): SpecExample | "unnamed" | null {
  const def = inGroup && /^\s*def\s+(test_\w*[?!]?)/.exec(line);
  if (def) return { text: def[1]!, method: rubyRegexpSource(def[1]!) };
  if (/^\s*(?:it|specify)\s*(?:do\b|\{)/.test(line)) return "unnamed";
  const head = /^\s*(it|specify|test)(?:\s*\(\s*|\s+)(?=[^\s=])/.exec(line);
  if (!head || (head[1] === "test" && !inGroup)) return null;
  const name = description(line, head[0].length);
  if (!name || !/^\s*(?:$|[,){#]|do\b)/.test(line.slice(name.end))) return "unnamed";
  const method =
    head[1] === "test"
      ? `test_(?:\\d+_)?${name.source.replace(/(?:\\x20|\\x09)+/g, "[\\s_]+")}`
      : `test_\\d+_${name.source}`;
  return { text: name.text, method };
}

/** Regexp source over `Class#method` for the examples of groups and of the groups inside them. */
export const specGroupPattern = (...groups: string[]) =>
  `^${groups.length > 1 ? `(?:${groups.join("|")})` : groups[0]!}(?:::.+)?#test_`;

/** Regexp source over `Class#method` for one example of a group. */
export const specExamplePattern = (group: string, example: SpecExample) => `^${group}#${example.method}$`;

/**
 * The description of a Rails `test "…"` in a test class, "unnamed" when all of it is only known at run time
 * (`test "#{name}" do`), and null on a line without one.
 */
export function railsTest(line: string): SpecName | "unnamed" | null {
  const head = /^\s*test\s*\(?\s*(?=["'])/.exec(line);
  if (!head) return null;
  const name = description(line, head[0].length);
  return name ? { text: name.text, source: name.source } : /["']\s*\)?\s*(?:do\b|\{)/.test(line) ? "unnamed" : null;
}

/**
 * Regexp source over `Class#method` for a Rails `test "adds an item"` of a test class: `test_adds_an_item`, or
 * `test_0001_adds an item` with the minitest-spec-rails gem. The number has a leading zero, so that `test "page"`
 * isn't taken for `test "2024 page"`.
 */
export function railsTestPattern(className: string, { source }: SpecName): string {
  // Several wildcards in a row are slow to fail.
  const name = source.replace(/\[\\s\\S\]\*(?:(?:\\x20|\\x09)*\[\\s\\S\]\*)+/g, "[\\s\\S]*");
  // An empty value leaves one `_` for the whitespace on both sides of it.
  const method = name.replace(/(?:\\x20|\\x09)+/g, "_").replaceAll("_[\\s\\S]*_", "_(?:[\\s\\S]*_)?");
  return `^${className}#test_(?:${method}|0\\d{3}_${name})$`;
}

/** Strings and comments come first: a heredoc named in them is none. */
const HEREDOC =
  /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\s#.*|<<(?:[~-](["'`]?)([A-Za-z_]\w*)\1|(["'`]?)([A-Z_][A-Z\d_]*)\3(?!\w))/g;

/** The lines of heredoc texts, whose indentation says nothing about the blocks around them. */
export function rubyHeredocLines(lines: string[]): Set<number> {
  const inside = new Set<number>();
  const last = new Map(lines.map((line, i) => [line.trim(), i]));
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.includes("<<") || /^\s*#/.test(lines[i]!)) continue;
    for (const m of lines[i]!.matchAll(HEREDOC)) {
      const id = m[2] ?? m[4];
      // No terminator below: a shift or an append (`list <<ITEM`).
      if (!id || (last.get(id) ?? -1) <= i) continue;
      do inside.add(++i);
      while (lines[i]!.trim() !== id);
    }
  }
  return inside;
}
