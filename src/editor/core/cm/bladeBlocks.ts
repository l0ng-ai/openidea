/** Enter after a Blade block directive: `@if ($a)` gets its `@endif`, and the line between them is indented. */
import { indentUnit } from "@codemirror/language";
import { countColumn, EditorSelection, Prec, Text, type EditorState, type Extension } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import { editorPrefs } from "@/platform/editorSettings";
import { nextLiveSnippetField } from "./linkedSnippet";

interface Directive {
  from: number;
  to: number;
  /** In lower case: Blade finds directives by PHP method name. */
  name: string;
  /** The arguments as written, null without parentheses. */
  args: readonly string[] | null;
}

/** The blocks that need arguments, and their ends. */
const WITH_ARGS: Record<string, string> = {
  can: "endcan",
  canany: "endcanany",
  cannot: "endcannot",
  component: "endcomponent",
  componentfirst: "endcomponent",
  context: "endcontext",
  empty: "endempty",
  env: "endenv",
  error: "enderror",
  for: "endfor",
  foreach: "endforeach",
  forelse: "endforelse",
  fragment: "endfragment",
  hassection: "endif",
  hasstack: "endif",
  if: "endif",
  isset: "endisset",
  prependonce: "endPrependOnce",
  pushif: "endPushIf",
  pushonce: "endPushOnce",
  sectionmissing: "endif",
  session: "endsession",
  switch: "endswitch",
  unless: "endunless",
  while: "endwhile",
};
/** With their content as the second argument these are whole: `@section('title', 'Home')`. */
const WITHOUT_CONTENT: Record<string, string> = {
  prepend: "endprepend",
  push: "endpush",
  section: "endsection",
  slot: "endslot",
};
const ARGS_OPTIONAL: Record<string, string> = {
  auth: "endauth",
  guest: "endguest",
  once: "endonce",
  production: "endproduction",
};
/** Their content is not Blade; matched by their exact name. */
const RAW: Record<string, string> = { php: "endphp", verbatim: "endverbatim" };

/** The ends that do the same as another: Blade compiles most to `endif`. */
const SAME_END: Record<string, string> = {
  append: "endsection",
  endcomponentclass: "endcomponent",
  endcomponentfirst: "endcomponent",
  overwrite: "endsection",
  show: "endsection",
  stop: "endsection",
};
for (const name of "auth can canany cannot context empty env error guest isset once production session unless".split(
  " ",
))
  SAME_END[`end${name}`] = "endif";

const endKind = (end: string) => {
  const name = end.toLowerCase();
  return SAME_END[name] ?? name;
};
const ENDS = new Set(
  [WITH_ARGS, WITHOUT_CONTENT, ARGS_OPTIONAL, RAW, { lang: "endlang" }]
    .flatMap((ends) => Object.values(ends))
    .map(endKind),
);

/** The branches, and the kind of end of the blocks each can be in. */
const BRANCHES: Record<string, string> = {
  case: "endswitch",
  default: "endswitch",
  else: "endif",
  elseauth: "endif",
  elsecan: "endif",
  elsecanany: "endif",
  elsecannot: "endif",
  elseguest: "endif",
  elseif: "endif",
  elsepush: "endpushif",
  elsepushif: "endpushif",
  empty: "endforelse",
};

/** The end of the block that `directive` starts. */
function endOf({ name, args }: Directive): string | undefined {
  // `@lang('key')` prints a translation, `@lang(['name' => $a])` translates its content.
  if (name == "lang") return !args || args[0]?.startsWith("[") ? "endlang" : undefined;
  const whole = args && args.length > 1 && !(/^null$/i.test(args[1]!) && (name == "section" || args.length > 2));
  const blocks = [args ? WITH_ARGS : RAW, args && !whole ? WITHOUT_CONTENT : {}, ARGS_OPTIONAL];
  return blocks.find((ends) => Object.hasOwn(ends, name))?.[name];
}

const isBranch = (directive: Directive) => Object.hasOwn(BRANCHES, directive.name) && !endOf(directive);

/** The arguments in the parentheses at `at`, or null if they don't close. */
function readArgs(text: string, at: number): { to: number; args: string[] } | null {
  const token = /'(?:[^'\\]|\\[^])*'|"(?:[^"\\]|\\[^])*"|\/\*[^]*?\*\/|\/\/.*|#(?!\[).*|[()[\]{},]/g;
  token.lastIndex = at;
  const args: string[] = [];
  let depth = 0;
  let from = at + 1;
  for (let m; (m = token.exec(text));) {
    const [part] = m;
    if ("([{".includes(part)) depth++;
    else if (")]}".includes(part)) depth--;
    if (depth && (part != "," || depth > 1)) continue;
    // A comma can follow the last argument.
    const arg = text.slice(from, m.index).trim();
    if (arg) args.push(arg);
    from = token.lastIndex;
    if (!depth) return { to: from, args };
  }
  return null;
}

/** The end of the raw block `name` whose content starts at `at`, if it has one. */
function rawEnd(text: string, name: string, at: number): number | null {
  const tag = new RegExp(`@(?:${name}\\b(?![ \\t]*\\()|(${RAW[name]})\\b)`, "g");
  tag.lastIndex = at;
  for (let m; (m = tag.exec(text));) {
    // They don't nest: with another start before the end, that end is the other block's.
    if (m[1]) return m.index;
    if (!/[\w@]/.test(text[m.index - 1]!)) return null;
  }
  return null;
}

/** The directives of `text`, but for those in comments, in echoes and PHP, and in raw blocks. */
function bladeDirectives(text: string): Directive[] {
  const directives: Directive[] = [];
  const special = /@?\{\{(?:--)?|@?\{!!|<\?(?:php\b|=)|@(@?)(\w+)/g;
  const closes: Record<string, string> = { "{{--": "--}}", "{{": "}}", "{!!": "!!}" };
  for (let m; (m = special.exec(text));) {
    const [found, escaped, written] = m;
    const from = m.index;
    if (!written) {
      const start = found.replace("@", "");
      const end = closes[start] ?? "?>";
      const close = text.indexOf(end, special.lastIndex);
      // With another `{{` before the `}}`, the echo is unfinished.
      const next = end == "}}" ? text.indexOf(start, special.lastIndex) : -1;
      if (close >= 0 && (next < 0 || next > close)) special.lastIndex = close + end.length;
      continue;
    }
    // As Blade does, `@@if` and `a@if` are left as text.
    if (escaped || /\w/.test(text[from - 1] ?? "")) continue;
    let to = special.lastIndex;
    const space = /[ \t]*/y;
    space.lastIndex = to;
    space.test(text);
    const list = text[space.lastIndex] == "(" ? readArgs(text, space.lastIndex) : null;
    if (list) to = special.lastIndex = list.to;
    const name = written.toLowerCase();
    if (!list && Object.hasOwn(RAW, name)) {
      if (written != name) continue;
      directives.push({ from, to, name, args: null });
      const end = rawEnd(text, name, to);
      // Unlike other directives, it can follow a letter.
      if (end !== null) {
        special.lastIndex = end + 1 + RAW[name]!.length;
        directives.push({ from: end, to: special.lastIndex, name: RAW[name]!, args: null });
      }
      continue;
    }
    directives.push({ from, to, name, args: list && list.args });
  }
  return directives;
}

/** The blocks open after `directives`, and how many ends and branches have no block or are missing up to there. */
function openBlocks(directives: readonly Directive[]): { open: Directive[]; errors: number } {
  let errors = 0;
  const open: Directive[] = [];
  const kindAt = (index: number) => open.at(index) && endKind(endOf(open.at(index)!)!);
  for (const directive of directives) {
    const kind = endKind(directive.name);
    if (endOf(directive)) open.push(directive);
    else if (isBranch(directive)) {
      if (kindAt(-1) != BRANCHES[directive.name]) errors++;
    } else if (ENDS.has(kind)) {
      let start = open.length - 1;
      while (start >= 0 && kindAt(start) != kind) start--;
      // The blocks inside the one that ends here have no end.
      errors += start < 0 ? 1 : open.length - start - 1;
      if (start >= 0) open.length = start;
    }
  }
  return { open, errors };
}

const countErrors = (directives: readonly Directive[]) => {
  const { open, errors } = openBlocks(directives);
  return open.length + errors;
};

const indentAt = (doc: Text, pos: number) => /^[ \t]*/.exec(doc.lineAt(pos).text)![0];

/** Whether the first end below, after the blocks that have theirs, was written for the block at `index`. */
function hasOwnEnd({ doc, tabSize }: EditorState, directives: readonly Directive[], index: number): boolean {
  const start = directives[index]!;
  const end = endOf(start)!.toLowerCase();
  let depth = 0;
  const own = directives.slice(index + 1).find((directive) => {
    if (endOf(directive)) depth++;
    else if (ENDS.has(endKind(directive.name))) return depth-- == 0;
    return false;
  });
  if (!own || endKind(own.name) != endKind(end)) return false;
  // The other blocks it could end: by its name, or when that doesn't tell, by its indentation.
  const around = openBlocks(directives.slice(0, index)).open;
  const named = around.filter((block) => endOf(block)!.toLowerCase() == own.name);
  if (own.name == end ? !named.length : named.length) return own.name == end;
  const column = ({ from }: Directive) => countColumn(indentAt(doc, from), tabSize);
  const rivals = around.filter((block) => endKind(endOf(block)!) == endKind(end));
  return column(own) == column(start) && !rivals.some((block) => column(block) == column(start));
}

/** Whether the block that `directives[index]` starts has no end. */
function lacksEnd(state: EditorState, directives: readonly Directive[], index: number): boolean {
  const { to } = directives[index]!;
  const added = { from: to, to, name: endOf(directives[index]!)!.toLowerCase(), args: null };
  const closed = [...directives.slice(0, index + 1), added, ...directives.slice(index + 1)];
  // It does when the file is closer to valid with one, unless it is a block around it that has none.
  return countErrors(closed) < countErrors(directives) && !hasOwnEnd(state, directives, index);
}

/**
 * Enter at the end of a line that ends with the start of a block, or with a branch such as `@else`, goes one level
 * in, and adds the end of the block when it has none. Not on the same line: `text@endif` is not a directive.
 */
function enterAfterDirective(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (state.readOnly || ranges.length > 1 || !main.empty || !editorPrefs().smartKeys.smartIndent) return false;
  const line = state.doc.lineAt(main.head);
  const before = line.text.slice(0, main.head - line.from).trimEnd();
  if (!/[\w)]$/.test(before) || line.text.slice(main.head - line.from).trim()) return false;
  const directives = bladeDirectives(state.doc.toString());
  const index = directives.findIndex(({ to }) => to == line.from + before.length);
  const directive = directives[index];
  const end = directive && endOf(directive);
  if (!directive || (!end && !isBranch(directive))) return false;
  // In a live template Enter goes to the next field.
  if (nextLiveSnippetField(view)) return true;

  // Arguments can take several lines: the block is indented as the first one.
  const indent = indentAt(state.doc, directive.from);
  const inner = indent + state.facet(indentUnit);
  const lines = ["", inner];
  if (end && lacksEnd(state, directives, index)) lines.push(`${indent}@${end}`);
  view.dispatch({
    changes: { from: directive.to, to: line.to, insert: Text.of(lines) },
    selection: EditorSelection.cursor(directive.to + 1 + inner.length),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

export const bladeBlocks: Extension = Prec.high(keymap.of([{ key: "Enter", run: enterAfterDirective }]));
