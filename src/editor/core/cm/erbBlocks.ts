/** The `<% end %>` of Ruby blocks in ERB templates: `<% if a %>`, `<%= form_with do |f| %>`. */
import { indentUnit } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { clipboardDocumentPath } from "./clipboard";
import { blockEnds, blockEnter, type BlockSyntax, type BlockTag } from "./templateBlockEnds";

/** What the tag does to the blocks around it, in order: keywords and the braces of `{ |x| … }`. */
interface Tag extends BlockTag {
  steps: string[];
}

const LOOPS = new Set(["while", "until", "for"]);
/** `if` and its like are modifiers after a value: `<% next if a %>`. */
const CONDITIONS = new Set(["if", "unless", "while", "until"]);
const OPENERS = new Set(["if", "unless", "while", "until", "for", "case", "begin", "do", "def", "class", "module"]);
/** The branches, and the blocks each can be in. */
const BRANCHES: Record<string, readonly string[]> = {
  elsif: ["if"],
  else: ["if", "unless", "case", "begin", "def", "do"],
  when: ["case"],
  in: ["case"],
  rescue: ["begin", "def", "do"],
  ensure: ["begin", "def", "do", "else"],
};
/** The other keywords that a value follows. */
const BEFORE_VALUE = new Set(["and", "or", "not", "then"]);
const CLOSING: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

/** The end of the string or regular expression whose text starts at `at`. */
function skipQuoted(code: string, at: number, open: string, interpolated: boolean): number {
  const close = CLOSING[open] ?? open;
  let depth = 1;
  for (let i = at; i < code.length; i++) {
    const c = code[i]!;
    if (c == "\\") i++;
    else if (interpolated && c == "#" && code[i + 1] == "{") i = skipInterpolation(code, i + 2) - 1;
    else if (c == close) {
      if (!--depth) return i + 1;
    } else if (c == open) depth++;
  }
  return code.length;
}

function skipInterpolation(code: string, at: number): number {
  let depth = 1;
  for (let i = at; i < code.length; i++) {
    const c = code[i]!;
    if (c == '"' || c == "'" || c == "`") i = skipQuoted(code, i + 1, c, c != "'") - 1;
    else if (c == "{") depth++;
    else if (c == "}" && !--depth) return i + 1;
  }
  return code.length;
}

const TOKEN =
  /\\\n|\n|;|[^\S\n]+|#.*|["'`]|\?[^\w\s]|\$[^\w\s]|<<[~-]?(?:["'`][^"'`\n]+["'`]|[\p{L}_][\p{L}\p{N}_]*)|%[qQwWiIrsx]?[^\w\s]|\/|::?["']?|&?\.\s*[\p{L}_][\p{L}\p{N}_]*[?!]?|[@$]+[\p{L}\p{N}_]+|[\p{L}_][\p{L}\p{N}_]*(?:[?!](?!=))?(?::(?!:))?|\d[\w.]*|./gu;

/** Whether the method whose name starts at `at` is `name(a) = value`, which has no `end`; `a=(value)` is a setter. */
function isOneLineMethod(code: string, at: number): boolean {
  const name = /\s+(?:[\p{L}_][\p{L}\p{N}_]*\.)?[\p{L}_][\p{L}\p{N}_]*[?!]?/uy;
  name.lastIndex = at;
  if (!name.test(code)) return false;
  const end = name.lastIndex;
  return code[end] == "("
    ? /^\s*=\s/.test(code.slice(skipQuoted(code, end + 1, "(", false)))
    : /^\s+=\s/.test(code.slice(end));
}

/** The end of the heredocs `names`, whose text starts at `at`. */
function skipHeredocs(code: string, at: number, names: readonly string[]): number {
  for (const name of names)
    for (let line = ""; line != name && at < code.length;) {
      const end = code.indexOf("\n", at);
      line = code.slice(at, end < 0 ? undefined : end).trim();
      at = end < 0 ? code.length : end + 1;
    }
  return at;
}

function rubySteps(code: string): string[] {
  const steps: string[] = [];
  /** The previous token ends a value, so that an operator or a modifier follows. */
  let value = false;
  /** That value is a name, which can be a call: `split /,/`. */
  let name = false;
  /** The next `do` belongs to a loop. */
  let loop = false;
  /** The heredocs whose text starts on the next line. */
  const heredocs: string[] = [];
  const token = new RegExp(TOKEN);
  for (let m; (m = token.exec(code));) {
    const [text] = m;
    const c = text[0]!;
    const wasName = name;
    if (/^(?:\\\n|[^\S\n]+)$/.test(text) || c == "#") continue;
    name = false;
    if (c == "\n" && heredocs.length) {
      token.lastIndex = skipHeredocs(code, token.lastIndex, heredocs.splice(0));
      value = false;
    } else if (c == "\n" || c == ";") {
      if (value || c == ";") loop = false;
      value = false;
    } else if (c == '"' || c == "'" || c == "`") {
      token.lastIndex = skipQuoted(code, token.lastIndex, c, c != "'");
      value = true;
    } else if (c == "?" && text.length > 1) {
      // `?"` is a character, or the start of a ternary.
      if (value) token.lastIndex--;
      value = !value;
    } else if (/^<<./.test(text)) {
      const heredoc = text.replace(/^<<[~-]?|["'`]/g, "");
      // `a <<B` without the line `B` below is an operator.
      value = /^<<[~-]/.test(text) || code.slice(token.lastIndex).split(/\r?\n/).indexOf(heredoc) > 0;
      if (value) heredocs.push(heredoc);
      else token.lastIndex = m.index + 2;
    } else if (c == "/" || (c == "%" && text.length > 1)) {
      const argument = wasName && /\s/.test(code[m.index - 1] ?? "") && !/[\s=]/.test(code[m.index + 1] ?? " ");
      if (value && !argument) {
        // A division or a remainder.
        token.lastIndex = m.index + 1;
        value = false;
        continue;
      }
      token.lastIndex = skipQuoted(code, token.lastIndex, text.at(-1)!, !/^%[qwis]/.test(text));
      value = true;
    } else if (c == ":" && text.length > 1 && text != "::") {
      // `:"a b"`
      token.lastIndex = skipQuoted(code, token.lastIndex, text.at(-1)!, text.endsWith('"'));
      value = true;
    } else if (c == ":") {
      // `:if`, `:+`, `A::B`; the colon of `a ? b : c` has a space after it.
      const word = /[\p{L}_][\p{L}\p{N}_]*[?!]?|\[\]=?|[-+*/%<>=!~^&|]+@?/uy;
      word.lastIndex = token.lastIndex;
      value = word.test(code);
      if (value) token.lastIndex = word.lastIndex;
    } else if (c == "{") {
      steps.push(c);
      value = false;
    } else if (c == "}") {
      steps.push(c);
      value = true;
    } else if (/^[\p{L}_]/u.test(text)) {
      if (text.endsWith(":")) value = false;
      else if (text == "end") {
        steps.push(text);
        value = true;
      } else if (text == "do") {
        if (!loop) steps.push(text);
        loop = value = false;
      } else if (CONDITIONS.has(text) && value) value = false;
      else if (OPENERS.has(text)) {
        if (text != "def" || !isOneLineMethod(code, token.lastIndex)) steps.push(text);
        if (LOOPS.has(text)) loop = true;
        value = false;
      } else if (Object.hasOwn(BRANCHES, text)) {
        // The `in` of `for a in b`, and `a rescue b`.
        if (!value) steps.push(text);
        value = false;
      } else name = value = !BEFORE_VALUE.has(text);
    } else {
      value = text.length > 1 || /[\d)\]]/.test(c);
      name = /^&?\./.test(text);
    }
  }
  return steps;
}

/** The finished tags of `text` that run Ruby; one can't hold a `<%`. */
function erbTags(text: string): Tag[] {
  const tags: Tag[] = [];
  // `<%%` prints `<%`.
  const head = /<%(?:%(?!>)|#|==?|-)?/g;
  for (let start; (start = head.exec(text));) {
    if (start[0] == "<%%") continue;
    const from = head.lastIndex;
    const end = text.indexOf("%>", from);
    if (end < 0) break;
    if (start[0] == "<%#") {
      head.lastIndex = end + 2;
      continue;
    }
    const next = text.indexOf("<%", from);
    if (next >= 0 && next < end) {
      head.lastIndex = next;
      continue;
    }
    head.lastIndex = end + 2;
    tags.push({ from: start.index, to: end + 2, steps: rubySteps(text.slice(from, end)) });
  }
  return tags;
}

interface Block {
  word: string;
  tag: Tag;
}

/** The blocks open after `tags`, and how many steps Ruby would reject up to there. */
function openBlocks(tags: readonly Tag[]): { open: Block[]; errors: number } {
  const open: Block[] = [];
  let errors = 0;
  for (const tag of tags)
    for (const word of tag.steps) {
      const block = open.at(-1);
      if (word == "end" || word == "}") {
        if (block && (block.word == "{") == (word == "}")) open.pop();
        else errors++;
      } else if (Object.hasOwn(BRANCHES, word)) {
        if (!block || !BRANCHES[word]!.includes(block.word)) errors++;
        // Only an `ensure` can follow it.
        else if (word == "else") open[open.length - 1] = { ...block, word: "else" };
      } else open.push({ word, tag });
    }
  return { open, errors };
}

const countErrors = (tags: readonly Tag[]) => {
  const { open, errors } = openBlocks(tags);
  return open.length + errors;
};

const erb: BlockSyntax<Tag> = {
  close: "%>",
  tags: erbTags,
  isStart(tag) {
    const { open } = openBlocks([tag]);
    return open.length == 1 && open[0]!.word != "{";
  },
  isEnd: ({ steps }) => steps.length == 1 && steps[0] == "end",
  startOf: (tags, index) => openBlocks(tags.slice(0, index)).open.at(-1)?.tag,
  lacksEnd(tags, index) {
    // `end` has no name: the block lacks one when the file is closer to valid with it.
    const { to } = tags[index]!;
    const closed = [...tags.slice(0, index + 1), { from: to, to, steps: ["end"] }, ...tags.slice(index + 1)];
    return countErrors(closed) < countErrors(tags);
  },
  endFor(start) {
    // `<%-` and `-%>` trim the end's line as they do the start's.
    const [, trim, space] = /^<%(?:(-)|==?)?(\s?)/.exec(start)!;
    return `<%${trim ?? ""}${space && " "}end${space && " "}${start.endsWith("-%>") ? "-" : ""}%>`;
  },
};

/** Where the indentation is only for the reader: pages, not `config.yml.erb` or `mail.text.erb`. */
const INDENTED = /\.rhtml$|(?:^|[\\/])[^.\\/]*\.erb$|\.(?:html(?:\+\w+)?|turbo_stream|xml|svg|js)\.erb$/i;

export const erbBlocks: Extension = [
  blockEnds(erb),
  blockEnter(erb, ({ state }) => (INDENTED.test(state.facet(clipboardDocumentPath)) ? state.facet(indentUnit) : "")),
];
