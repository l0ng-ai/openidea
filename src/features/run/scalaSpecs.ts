/**
 * The tests of ScalaTest's spec styles: FlatSpec (`"A Stack" should "pop" in {`), WordSpec
 * (`"A Stack" when {`), FunSpec (`describe` / `it`) and FreeSpec (`"A Stack" - {`). The forms don't
 * overlap, so the class's base (often the project's own `UnitSpec`) doesn't have to tell the style.
 */

export interface ScalaSpec {
  /** Offset of the statement. */
  pos: number;
  /** The scopes and the test as ScalaTest's reporter prints them; joined by a space, the test's name. */
  path: string[];
  /** A scope: the full names of the tests in it. */
  tests?: string[];
}

// Matched against the masked text: a string keeps its first quotes, its contents are spaces. No two
// neighbours match the same whitespace, so a long string doesn't make a failed match slow.
const STRING = String.raw`"[" ]*(?:[^\S ]\s*)?`;
const PARENS = String.raw`\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)`;
const TAGS = String.raw`(?:taggedAs\s*(?:[\w.]+\s*)?(?:${PARENS}\s*)?)?`;
const OPENS = String.raw`(?:\{|:[^\S\n]*(?=\n))`;
const FLAT = new RegExp(
  String.raw`(?:(${STRING})|(?:it|they|ignore)\s+)(should|must|can)\s+(${STRING})${TAGS}(in|ignore|is)\b`,
  "y",
);
const SUBJECT = new RegExp(String.raw`(${STRING})(?:should|must|can)\s+(?!\{|:)`, "y");
const BEHAVIOR = new RegExp(String.raw`behavior(?:\s+of\s+|\.of\s*\(\s*)(${STRING})`, "y");
const WORDS = new RegExp(String.raw`(?:(${STRING})|(?:it|they)\s+)(when|should|must|can|which|that)\s*${OPENS}`, "y");
const DESCRIBE = new RegExp(String.raw`describe\s*\(\s*(${STRING})\)\s*${OPENS}`, "y");
const FREE = new RegExp(String.raw`(${STRING})-\s*${OPENS}`, "y");
const IN = new RegExp(String.raw`(${STRING})${TAGS}(in|ignore|is)\b`, "y");
const IT = new RegExp(String.raw`(it|they|ignore)\s*\(\s*(${STRING})[,)]`, "y");
const DECLARATION =
  "(?:import|val|var|def|lazy|implicit|given|override|private|protected|final|sealed|abstract|type|class|object|trait|case)";
/** A statement that gives a FlatSpec another subject, one the patterns above can't read. */
const OTHER_SUBJECT = new RegExp(
  String.raw`(?!(?:it|they|ignore|${DECLARATION})\b|@)(?:behavior\b|(?:[^\n(){}[\]]|\([^()\n]*\))*\s(?:should|must|can)\s+(?![=:]))`,
  "y",
);
/** Anything that looks like a test, for the ones whose name is computed or shared. */
const TEST_LIKE = /["\w)\]]\s+in(?:\s*[{(]|\s+\w|:[^\S\n]*$)|\b(?:it|they)\s*\(|\bbehave\s+like\b/gm;
/** Statements that register no tests; any other one might, by calling a method with shared tests. */
const NO_TESTS = new RegExp(
  String.raw`(?:${DECLARATION}|before|after|info|note|alert|markup|pending|println)\b|@|\w+\s*=[^=]`,
  "y",
);
/** The longest list of names a scope may run: Windows limits a command to 8191 characters. */
const MAX_NAMES = 7000;

const CLOSING: Record<string, string> = { "{": "}", "(": ")", "[": "]" };

/** The end of the brackets opened at `open`: the offset of the closing one. */
function closing(code: string, open: number, end: number): number {
  const stack: string[] = [];
  for (let i = open; i < end; i++) {
    const c = code[i]!;
    if (CLOSING[c]) stack.push(CLOSING[c]);
    else if (c === stack.at(-1) && (stack.pop(), !stack.length)) return i;
  }
  return end;
}

const columnOf = (code: string, pos: number) => pos - (code.lastIndexOf("\n", pos - 1) + 1);

/** The end of an indented (Scala 3) block opened by the `:` at `colon` in a statement at `column`. */
function indentedEnd(code: string, colon: number, column: number, end: number): number {
  const line = /\n([^\S\n]*)(?=\S)/g;
  line.lastIndex = colon;
  for (let m; (m = line.exec(code)) && m.index < end;) if (m[1]!.length <= column) return m.index;
  return end;
}

/** The body of the class declared at `pos`, whose heading can span lines; null when it has none. */
export function scalaClassBody(code: string, pos: number): { start: number; end: number } | null {
  for (let i = pos; i < code.length; i++) {
    const c = code[i]!;
    if (c === "{") return { start: i + 1, end: closing(code, i, code.length) };
    if (c === "(" || c === "[") i = closing(code, i, code.length);
    else if (c === ":" && /^[^\S\n]*\n/.test(code.slice(i + 1, i + 200)))
      return { start: i + 1, end: indentedEnd(code, i, columnOf(code, pos), code.length) };
    else if (
      c === "\n" &&
      !/^\s*(?:extends\b|with\b|[{(,])/.test(code.slice(i, i + 1000)) &&
      !/(?:\b(?:extends|with)|,)\s*$/.test(code.slice(pos, i))
    )
      return null;
  }
  return null;
}

/**
 * The tests and scopes in the class body from `start` to `end`. `code` is `text` with comments and
 * strings blanked (`stripCommentsAndStrings`). A name that isn't a plain string gets no test, and a
 * scope with such a test gets no entry: its tests can't be listed.
 */
export function scalaSpecs(text: string, code: string, start: number, end: number): ScalaSpec[] {
  const out: ScalaSpec[] = [];

  const match = (re: RegExp, pos: number) => {
    re.lastIndex = pos;
    return re.exec(code);
  };
  /** The value of the string starting at `pos`; undefined when it has none to run a test by. */
  const stringAt = (pos: number): string | undefined => {
    const m = /^(?:"""(.*?)"""(?!")|"((?:[^"\\\n]|\\.)*)")/.exec(text.slice(pos, pos + 2000));
    if (!m) return undefined;
    if (m[1] !== undefined) return m[1].trim();
    try {
      return (JSON.parse(`"${m[2]!.replace(/\t/g, "\\t").replace(/\\'/g, "'")}"`) as string).trim();
    } catch {
      return undefined;
    }
  };
  /** The test statements read so far, minus the calls that may register others. */
  let known = 0;
  /** Whether `tests` can stand for the scope: they are all the tests from `from` to `to`; `before`: `known` at `from`. */
  const complete = (tests: string[], from: number, to: number, before: number) =>
    tests.length > 0 &&
    JSON.stringify(tests).length + 5 * tests.length <= MAX_NAMES &&
    (code.slice(from, to).match(TEST_LIKE)?.length ?? 0) <= known - before;

  /** Returns the tests found. `verb`: the word before the names in this scope (`should` in `"A Stack" should {`). */
  function read(from: number, to: number, path: string[], verb: string): string[] {
    const all: string[] = [];
    /** What `it` stands for; undefined when it can't be read. */
    let subject: string | undefined = "";
    /** The `behavior of` whose tests are being read. */
    let behavior: { spec: ScalaSpec; tests: string[]; from: number; known: number } | null = null;
    const endBehavior = (at: number) => {
      if (behavior && complete(behavior.tests, behavior.from, at, behavior.known)) behavior.spec.tests = behavior.tests;
      else if (behavior) out.splice(out.indexOf(behavior.spec), 1);
      behavior = null;
    };
    const add = (pos: number, names: (string | undefined)[], ignored: boolean) => {
      if (names.includes(undefined)) return;
      known++;
      if (ignored) return;
      const full = [...path, ...(names as string[])].filter(Boolean);
      out.push({ pos, path: full });
      all.push(full.join(" "));
      behavior?.tests.push(full.join(" "));
    };
    const own = (name: string | undefined) => (name ? `${verb} ${name}`.trim() : undefined);

    /**
     * Reads the statement at `pos` and returns where to go on: past what it matched, or its scope.
     * `continued`: the line is deeper than the body's first one, so it may belong to the statement above.
     */
    const statement = (pos: number, continued: boolean): number => {
      let m: RegExpExecArray | null;
      if ((m = match(BEHAVIOR, pos))) {
        endBehavior(pos);
        subject = stringAt(pos + m[0].length - m[1]!.length);
        if (!subject) return pos;
        behavior = { spec: { pos, path: [...path, subject] }, tests: [], from: pos, known };
        out.push(behavior.spec);
      } else if ((m = match(FLAT, pos))) {
        if (m[1]) {
          endBehavior(pos);
          subject = stringAt(pos);
        }
        const name = stringAt(code.indexOf('"', pos + (m[1]?.length ?? 0)));
        if (m[4] === "in") add(pos, [subject, name ? `${m[2]} ${name}` : undefined], m[0].startsWith("ignore"));
        return pos + m[0].length - 1;
      } else if ((m = match(WORDS, pos)) || (m = match(DESCRIBE, pos)) || (m = match(FREE, pos))) {
        const word = m[2];
        const quote = m[0].indexOf('"');
        // `it` repeats the scope before it, which only a top-level one can.
        const name = quote >= 0 ? stringAt(pos + quote) : path.length ? undefined : subject;
        const joined = word === "which" || word === "that";
        if (word && quote >= 0) subject = name && joined ? `${name} ${word}` : name;
        const scope = [...path, `${own(name) ?? ""}${joined ? ` ${word}` : ""}`].filter(Boolean);
        const open = pos + m[0].length - 1;
        const braces = code[open] === "{";
        const close = braces ? closing(code, open, to) : indentedEnd(code, open, columnOf(code, pos), to);
        if (name === undefined) return close;
        const spec: ScalaSpec = { pos, path: scope };
        out.push(spec);
        const before = known;
        const tests = read(open + 1, close, scope, word && !joined ? word : "");
        if (scope.length && complete(tests, open + 1, close, before)) spec.tests = tests;
        else out.splice(out.indexOf(spec), 1);
        all.push(...tests);
        return close;
      } else if ((m = match(IN, pos))) {
        if (m[2] === "in") add(pos, [own(stringAt(pos))], false);
        return pos + m[0].length - 1;
      } else if ((m = match(IT, pos))) {
        if (m[1] !== "ignore") add(pos, [own(stringAt(pos + m[0].indexOf('"')))], false);
      } else if (continued) {
        return pos;
      } else if ((m = match(SUBJECT, pos)) || match(OTHER_SUBJECT, pos)) {
        endBehavior(pos);
        subject = m ? stringAt(pos) : undefined;
      } else if (!match(NO_TESTS, pos)) known--;
      return pos;
    };

    /** The columns of the body's first line, of the last line, and of a line ending in `=` above. */
    let column: number | undefined;
    let last = 0;
    let definition: number | undefined;
    let continued = false;
    let skipped = false;
    for (let pos = from; pos < to; pos++) {
      if (/[\s;]/.test(code[pos]!)) continue;
      const at = columnOf(code, pos);
      if (!code.slice(pos - at, pos).trim()) {
        column ??= at;
        continued = at > column;
        const before = code.slice(from, pos).trimEnd().at(-1);
        if (before === "=") definition = last;
        else if (definition !== undefined && at <= definition) definition = undefined;
        last = at;
        // A definition's body, or the rest of a name (`"a long " +`). In an indented body, deeper
        // lines are also a block of a scope or method that wasn't read.
        skipped = before === "+" || definition !== undefined || (continued && code[from - 1] !== "{");
      }
      if (!skipped) pos = statement(pos, continued);
      // The rest of the statement's line, past the blocks it opens.
      for (; pos < to && !/[\n;]/.test(code[pos]!); pos++) if (CLOSING[code[pos]!]) pos = closing(code, pos, to);
    }
    endBehavior(to);
    return all;
  }

  read(start, end, [], "");
  return out;
}
