/** Escape sequences in the strings of languages whose grammar has no nodes for them. */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { IterMode } from "@lezer/common";
import { literalKindAt, literalRanges, type LiteralRange } from "./literals";
import { documentLanguage } from "./renderedDocs";
import { sqlReadsBackslashes } from "./stringClipboard";

/** How a string without escapes opens, from its prefix on; null where every string has them. */
const RAW_STRING: Record<string, RegExp | null> = {
  java: null,
  kotlin: /^\$*"""/,
  csharp: /^\$*(?:@|""")/,
  go: /^`/,
  rust: /^[bc]?r/,
  swift: /^#/,
  scala: /^(?:raw)?"""|^raw"/,
  dart: /^r['"]/,
  groovy: null,
  ruby: /^(?:'|%q)/,
  shellscript: null,
  yaml: /^'/,
  lua: /^\w*\[/,
  perl: /^'/,
  r: /^[rR]["']/,
  powershell: /^@?'/,
  ocaml: /^\{/,
  fsharp: /^\$*(?:@|""")/,
  d: /^(?:r"|`)/,
  proto: null,
  textproto: null,
};

/** Languages where a backslash starts an escape outside string tokens too: JSON's keys, Erlang's `$\n`. */
const EVERYWHERE = new Set(["json", "jsonc", "jsonl", "properties", "erlang"]);

const ESCAPE = /\\(?:u\{[\da-fA-F_ ]*\}|u+[\da-fA-F]{4}|U[\da-fA-F]{8}|x\{[\da-fA-F ]*\}|x[\da-fA-F]{1,2}|[^])/g;
const BACKTICK_ESCAPE = /`(?:u\{[\da-fA-F]*\}|[^])/g;

/** Characters to look at before and after a place: more than an escape or a string's prefix takes. */
const NEAR = 60;

/** Languages of stream modes where only a raw string goes on to the next line. */
const ONE_LINE = new Set(["kotlin", "csharp"]);

/** Languages with string nodes, which hold together a string that another language is injected in. */
const STRING_NODE: Record<string, RegExp> = {
  java: /^(?:StringLiteral|TextBlock|CharacterLiteral)$/,
  go: /^(?:String|Rune)$/,
  rust: /^(?:String|RawString|Char)$/,
  yaml: /^QuotedLiteral$/,
};

/** The string literals that overlap `from..to`; stream modes cut them at line breaks and interpolations. */
function strings(state: EditorState, from: number, to: number, language: string): LiteralRange[] {
  const node = STRING_NODE[language];
  if (!node) return literalRanges(state).filter((r) => r.kind === "string" && r.to > from && r.from < to);
  const out: LiteralRange[] = [];
  (ensureSyntaxTree(state, to, 50) ?? syntaxTree(state)).iterate({
    from,
    to,
    mode: IterMode.IgnoreMounts,
    enter: (n) => {
      if (node.test(n.name)) out.push({ from: n.from, to: n.to, kind: "string" });
    },
  });
  return out;
}

/**
 * Whether the string is known to be raw. A part after an interpolation or a line break may look like
 * the opening of another string, so it is not: a letter that keeps its case beats a broken escape.
 */
function isRaw(state: EditorState, { from }: LiteralRange, language: string): boolean {
  const raw = RAW_STRING[language];
  if (!raw) return false;
  const line = state.doc.lineAt(from);
  const before = state.sliceDoc(Math.max(line.from, from - NEAR), from);
  const prefix = /[\w$@#]*$/.exec(before)![0];
  const lead = before.slice(0, before.length - prefix.length);
  const open = prefix + state.sliceDoc(from, from + 8);
  if (/[)}]$/.test(lead)) return false;
  const startsLine = !lead.trim() && line.number > 1 && !STRING_NODE[language];
  if (startsLine && ONE_LINE.has(language) && !/^[\w$@]*["']/.test(open)) return true;
  if (!raw.test(open)) return false;
  if (!startsLine || ONE_LINE.has(language)) return true;
  // An argument or element on a line of its own, not a line of a longer string.
  const start = Math.max(0, line.from - NEAR);
  const above = state.sliceDoc(start, line.from).trimEnd();
  return /[([{,=:+]$/.test(above) && literalKindAt(state, start + above.length - 1) !== "string";
}

/** The escape sequences that overlap `from..to`, in order. */
export function textEscapes(state: EditorState, from: number, to: number): Array<{ from: number; to: number }> {
  const language = state.facet(documentLanguage);
  const everywhere = EVERYWHERE.has(language);
  const sql = language === "sql";
  if (!everywhere && !sql && RAW_STRING[language] === undefined) return [];
  const [mark, escape] = language === "powershell" ? ["`", BACKTICK_ESCAPE] : ["\\", ESCAPE];
  // Start near `from`, but not in the middle of an escape or of a run of backslashes.
  const line = state.doc.lineAt(from).from;
  let start = Math.max(line, from - NEAR);
  while (start > line && state.sliceDoc(start - 1, start) === mark) start--;
  if (!state.sliceDoc(start, to).includes(mark)) return [];

  const out: Array<{ from: number; to: number }> = [];
  const scan = (begin: number, end: number) => {
    begin = Math.max(begin, start);
    for (const m of state.sliceDoc(begin, Math.min(end, to + NEAR)).matchAll(escape)) {
      const at = begin + m.index;
      if (at < to && at + m[0].length > from) out.push({ from: at, to: at + m[0].length });
    }
  };
  if (everywhere) {
    scan(start, state.doc.length);
    return out;
  }
  for (const r of strings(state, from, to, language)) {
    const open = state.sliceDoc(r.from, r.from + 2);
    // Snowflake's `$$…$$` has no escapes.
    const escapes = sql
      ? (sqlReadsBackslashes(state) && open !== "$$") || /^e'/i.test(open)
      : !isRaw(state, r, language);
    if (escapes) scan(r.from, r.to);
  }
  return out;
}
