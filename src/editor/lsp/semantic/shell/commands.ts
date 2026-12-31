/**
 * The commands of a shell script, each with its pipeline and `&&` / `||` list. Reserved words are not part of
 * a command, so the condition and the body of an `if` or a loop are commands of their own.
 */
export interface ShellCommand {
  from: number;
  to: number;
  /** The command without comments, on one line unless a quoted string or a substitution has a line break. */
  text: string;
}

const META = /[ \t\n;&|<>()]/;
/** What stands right before a reserved word inside a substitution. */
const COMMAND_START = /(?:[;&|({\n)]|[ \t\n;&|({)](?:if|then|elif|else|while|until|do|!|time))$/;
const ESAC = /esac(?![^ \t\n;&|<>()])/y;
/** An expansion that gives a word in place of the value. */
const PLAIN_QUOTES = /\$\{[!#]?(?:\w+|[@*#?$!-])(?:\[[^\]]*\])?:?[-=+?]/y;
const CASE_END = /;;&|;[;&]/y;
/** Reserved words a command follows. */
const LEADS = new Set(["if", "then", "elif", "else", "while", "until", "do", "{", "!", "time", "coproc"]);
/** What stands between a word of `LEADS` and the command: an option, or the name of a coprocess. */
const LEAD_ARGUMENTS: Record<string, RegExp | undefined> = {
  time: /[ \t]+-p(?![^ \t\n;])/y,
  coproc: /[ \t]+\w+(?=[ \t]+(?:[{(]|(?:if|while|until|for|select|case)[ \t]))/y,
};
/** Reserved words that end a compound command; only redirections and operators follow. */
const CLOSERS = new Set(["done", "fi", "esac", "}"]);
/** Words whose line is not a command itself (`@test` is Bats). */
const HEADERS = new Set(["for", "select", "@test"]);
/** What can't be a part of a list sent on its own line: the list ends before it. */
const COMPOUNDS = new Set(["if", "while", "until", "for", "select", "case", "{", "[[", "function"]);
/** After `!` or `time`: one of them. */
const COMPOUND_NEXT =
  /(?:[ \t]+(?:!|time|-p))*[ \t]*(?:\(|[ \t](?:if|while|until|for|select|case|\{|\[\[|function)(?![^ \t\n;&|<>()]))/y;

/** The commands of `text`, in order. */
export function shellCommands(text: string): ShellCommand[] {
  const commands: ShellCommand[] = [];
  let pos = 0;
  let heredocs: { word: string; tabs: boolean }[] = [];
  /** The here-documents known to have no end further on. */
  const unended = new Set<string>();

  const at = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = pos;
    return re.exec(text);
  };
  const skipLine = () => {
    const end = text.indexOf("\n", pos);
    pos = end < 0 ? text.length : end;
  };
  /** The offset after the line that ends a here-document, or -1. */
  const heredocEnd = (word: string, tabs: boolean): number => {
    for (let found = text.indexOf(word, pos); found >= 0; found = text.indexOf(word, found + 1)) {
      const end = found + word.length;
      let start = found;
      while (tabs && text[start - 1] === "\t") start--;
      if (text[start - 1] === "\n" && (end === text.length || text[end] === "\n"))
        return Math.min(end + 1, text.length);
    }
    return -1;
  };
  /** Moves past a line break and the here-documents started before it. */
  const newline = () => {
    pos++;
    for (const { word, tabs } of heredocs) {
      const key = `${tabs}${word}`;
      const end = unended.has(key) ? -1 : heredocEnd(word, tabs);
      if (end < 0) unended.add(key);
      else pos = end;
    }
    heredocs = [];
  };
  const redirection = () => {
    const open = at(/<<<|<<(-?)[ \t]*/y);
    pos += open ? open[0].length : 1;
    if (!open || open[0] === "<<<") return;
    const from = pos;
    if (pos < text.length && !META.test(text[pos]!)) skipWord();
    const word = text.slice(from, pos).replace(/["'\\]/g, "");
    if (word) heredocs.push({ word, tabs: !!open[1] });
  };
  const skipQuoted = (quote: string, escapes: boolean) => {
    for (pos++; pos < text.length && text[pos] !== quote;) {
      if (escapes && text[pos] === "\\") pos += 2;
      else if (quote !== '"' || !skipExpansion(true)) pos++;
    }
    pos++;
  };
  /** Moves past the quotes, substitution or expansion at `pos`, if there is one; `"` only starts a string outside one. */
  const skipExpansion = (inString: boolean): boolean => {
    const c = text[pos];
    const next = text[pos + 1];
    if (c === "\\") pos += 2;
    else if (c === "`") skipQuoted("`", true);
    else if (c === "$" && next === "(") skipNested(")", false);
    else if (c === "$" && next === "{") skipNested("}", inString);
    else if (inString) return false;
    else if (c === '"') skipQuoted('"', true);
    else if (c === "'") skipQuoted("'", false);
    else if (c === "$" && next === "'") {
      pos++;
      skipQuoted("'", true);
    } else return false;
    return true;
  };
  /** Whether a command, not an argument, starts at `pos` inside a substitution. */
  const startsCommand = (): boolean => {
    let end = pos;
    while (text[end - 1] === " " || text[end - 1] === "\t") end--;
    return COMMAND_START.test(text.slice(Math.max(0, end - 6), end));
  };
  /** Moves from before an opening bracket to after its `close`. In arithmetic and patterns (`literal`) `<<` and `#` are plain. */
  const skipNested = (close: ")" | "}", inString: boolean, inLiteral = false) => {
    // In a string `'` quotes in `${x#'"'}`, but not in `${x:-it's}`.
    const plainQuotes = inString && !!at(PLAIN_QUOTES);
    if (text[pos] === "$") pos++;
    const literal = inLiteral || text.startsWith("((", pos);
    pos++;
    let cases = 0;
    let pattern = false;
    while (pos < text.length && text[pos] !== close) {
      const c = text[pos]!;
      const reserved = close === ")" && !!at(/(?:case|esac|\[\[)(?![^ \t\n;&|<>()])/y) && startsCommand();
      if (reserved && cases && c === "e") {
        pos += 4;
        cases--;
        pattern = false;
      } else if (pattern && !/[ \t\n#]/.test(c)) {
        skipPattern();
        pattern = false;
      } else if (reserved && c === "c") {
        pos += 4;
        pattern = caseHeader();
        if (pattern) cases++;
      } else if (reserved && c === "[") {
        skipTest();
      } else if (cases && at(CASE_END)) {
        pos += at(CASE_END)![0].length;
        pattern = true;
      } else if (plainQuotes && c === "'") pos++;
      else if (inString && text.startsWith("${", pos)) skipNested("}", true);
      else if (skipExpansion(false)) continue;
      else if (close === "}") pos++;
      else if (c === "\n") newline();
      else if (c === "(") skipNested(")", false, literal);
      else if (c === "<" && !literal) redirection();
      else if (c === "#" && !literal && /[ \t\n;&|(]/.test(text[pos - 1]!)) skipLine();
      else pos++;
    }
    pos++;
  };
  const skipWord = () => {
    while (pos < text.length && !META.test(text[pos]!)) {
      if (text[pos] === "\\" && text[pos + 1] === "\n") return;
      if (at(/[?*+@!]\(/y)) {
        pos++;
        skipNested(")", false, true);
      } else if (!skipExpansion(false)) pos++;
    }
  };

  /** Moves past a `[[ … ]]`, from its start or right after `[[`. */
  const skipTest = () => {
    while (pos < text.length && !at(/\]\](?![^ \t\n;&|<>()])/y)) {
      if (text[pos] === "#" && /[ \t\n]/.test(text[pos - 1]!)) skipLine();
      else if (META.test(text[pos]!) || text.startsWith("\\\n", pos)) pos++;
      else skipWord();
    }
    pos += 2;
  };
  /** Moves past ` WORD in` after `case`; false when it isn't there. */
  const caseHeader = (): boolean => {
    pos += at(/[ \t\n]*/y)![0].length;
    skipWord();
    const word = at(/[ \t\n]+in(?![^ \t\n;&|<>()])/y);
    pos += word?.[0].length ?? 0;
    return !!word;
  };
  /** Moves past a `case` pattern and its `)`. */
  const skipPattern = () => {
    if (text[pos] === "(") pos++;
    while (pos < text.length && text[pos] !== ")") {
      if (META.test(text[pos]!) || text.startsWith("\\\n", pos)) pos++;
      else skipWord();
    }
    pos++;
  };

  /** The command being read: `text` up to `to`; `before` is it without its last operator and what follows that. */
  let current = null as (ShellCommand & { before?: ShellCommand }) | null;
  /** The last operator of `current` has no right side yet. */
  let waiting = false;
  /** The rest up to the next operator or separator is no command. */
  let ignored = false;
  /** The subshells and `case` commands around `pos`. */
  const around: ("(" | "case")[] = [];
  /** A `case` pattern comes next. */
  let pattern = false;

  const finish = () => {
    const command = waiting ? current?.before : current;
    if (command && !ignored) commands.push({ from: command.from, to: command.to, text: command.text });
    current = null;
    ignored = waiting = false;
  };
  /** Ends the list before its last operator: what follows that is no command. */
  const dropLast = () => {
    waiting = true;
    finish();
  };
  /** Adds the token from `from` to `pos` to the command, or starts one with it. */
  const add = (from: number) => {
    const token = text.slice(from, pos);
    if (!current) current = { from, to: pos, text: token };
    else {
      const gap = text.slice(current.to, from);
      current.text += (gap === "\\\n" ? "" : gap.includes("\n") ? " " : gap) + token;
      current.to = pos;
    }
    waiting = false;
  };
  while (pos < text.length) {
    const c = text[pos]!;
    const from = pos;
    if (c === " " || c === "\t") pos++;
    else if (c === "\\" && text[pos + 1] === "\n") pos += 2;
    else if (c === "#") skipLine();
    else if (c === "\n") {
      newline();
      if (!waiting) finish();
    } else if (pattern && !at(ESAC)) {
      skipPattern();
      pattern = false;
    } else if (c === ";" || (c === "&" && !/[&>]/.test(text[pos + 1] ?? ""))) {
      const separator = at(CASE_END)?.[0] ?? c;
      pos += separator.length;
      finish();
      if (separator.length > 1 && around.at(-1) === "case") pattern = true;
    } else if (c === "|" || (c === "&" && text[pos + 1] === "&")) {
      pos += /[|&]/.test(text[pos + 1] ?? "") ? 2 : 1;
      if (current && !ignored) {
        const before = { from: current.from, to: current.to, text: current.text };
        add(from);
        current.before = before;
        waiting = true;
      } else finish();
    } else if (c === ")") {
      pos++;
      finish();
      if (around.at(-1) === "(") {
        around.pop();
        ignored = true;
      }
    } else if (c === "<" || c === ">" || c === "&") {
      if (c === "<" && text[pos + 1] !== "&") redirection();
      else pos += at(/&>>?|>[>&|]?|<&/y)![0].length;
      if (text[pos] === "(") skipNested(")", false);
      if (!ignored) add(from);
    } else if (c === "(") {
      if (ignored) skipNested(")", false);
      else if (current && !waiting) {
        const parameters = at(/\([ \t]*\)/y);
        if (parameters && text[pos - 1] !== "=") {
          // A function's name.
          pos += parameters[0].length;
          dropLast();
        } else {
          // An array: explainshell.com can't read one.
          skipNested(")", false);
          dropLast();
          ignored = true;
        }
      } else {
        finish();
        if (text[pos + 1] === "(") {
          skipNested(")", false);
          ignored = true;
        } else {
          pos++;
          around.push("(");
        }
      }
    } else if (c === "!" && text[pos + 1] === "(" && (!current || waiting)) {
      // `!(` before a command is a subshell, not a pattern.
      pos++;
    } else {
      skipWord();
      const word = text.slice(from, pos);
      if (waiting && (COMPOUNDS.has(word) || (/^(?:!|time)$/.test(word) && at(COMPOUND_NEXT)))) finish();
      if (ignored) continue;
      if (current) add(from);
      else if (LEADS.has(word)) pos += LEAD_ARGUMENTS[word] ? (at(LEAD_ARGUMENTS[word])?.[0].length ?? 0) : 0;
      else if (CLOSERS.has(word)) {
        if (word === "esac" && around.at(-1) === "case") {
          around.pop();
          pattern = false;
        }
        ignored = true;
      } else if (HEADERS.has(word)) {
        // The list of a loop may start on the next line.
        pos += at(/[ \t]+\w+[ \t\n]+in(?=[ \t\n;])/y)?.[0].length ?? 0;
        ignored = true;
      } else if (word === "case") {
        pattern = caseHeader();
        if (pattern) around.push("case");
      } else if (word === "function") pos += at(/[ \t]+[^ \t\n;&|<>()]+(?:[ \t]*\([ \t]*\))?/y)?.[0].length ?? 0;
      else if (word === "[[") {
        skipTest();
        ignored = true;
      } else add(from);
    }
  }
  // Past the end when a quote or a bracket is not closed.
  if (pos === text.length) finish();
  return commands;
}
