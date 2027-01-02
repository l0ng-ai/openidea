/**
 * IntelliJ IDEA's language injection comments: `// language=SQL`, `/* language=JSON *\/` or, in hosts that
 * comment with `#`, `# language=sql` right before a declaration, assignment, return or argument parses the
 * string literal that follows as that language. Literals joined with `+` count as one fragment.
 *
 * The id is IDEA's (`SQL`, `JSON`, `RegExp`…) or any editor language name or alias, matched loosely.
 */
import { LanguageDescription, ParseContext, syntaxTree, type Language } from "@codemirror/language";
import type { CompletionSource } from "@codemirror/autocomplete";
import type { Input, NestedParse, Parser, SyntaxNode, SyntaxNodeRef } from "@lezer/common";

/** A mode by `LanguageDescription` name or alias, with the tag patches of a file in that language. */
export type LanguageResolver = (name: string) => Language | LanguageDescription | null;

export interface CommentHost {
  /** Nodes a language comment can stand right before. */
  targets: ReadonlySet<string>;
  /** String literal nodes. */
  literals: ReadonlySet<string>;
  /** Expressions whose literals form one fragment (`"select …" + "from …"`). */
  joins: ReadonlySet<string>;
  /** Nodes not searched for the literal: bodies of nested functions and classes. */
  opaque: ReadonlySet<string>;
  /** The literal's text without quotes, substitutions and escapes. */
  content(literal: SyntaxNode, input: Input): { from: number; to: number }[];
  /** Custom lookup for the comment preceding `node` (defaults to `node.prevSibling`). */
  commentBefore?(node: SyntaxNode): SyntaxNode | null;
  /** Where a comment is written for `commentBefore` to find it, or null (defaults to `commentStart`). */
  commentStart?(node: SyntaxNode): number | null;
  /** Whether the code around `literal` names its language already (a tag, an annotation), even while it is empty. */
  embedded?(literal: SyntaxNode, input: Input): boolean;
  /** Optional filter for target nodes (e.g. only concatenation `BinaryExpression`). */
  canTarget?(node: SyntaxNode, input: Input): boolean;
  /** Optional filter for join nodes (e.g. only `.` in PHP or `+` in C++). */
  canJoin?(node: SyntaxNode, input: Input): boolean;
  /** Optional parser wrapper applied after `parseMixed` (e.g. YAML incremental fragment invalidation). */
  wrapParser?(parser: Parser): Parser;
  /** The host's own embedded languages (JPQL and SpEL in Java), by lowercase id. */
  own?: (id: string) => Parser | null;
}

// `comment` is the node of the modes that only have a tokenizer (Kotlin).
const COMMENTS = new Set(["LineComment", "BlockComment", "Comment", "comment"]);

const LANGUAGE_COMMENT = /^(?:\/\/|\/\*+|#)\s*language\s*=\s*([\w.+#-]+)/;

/** IDEA's ids that are not an editor language name or alias. */
const IDEA_IDS: Record<string, string> = {
  genericsql: "SQL",
  mariadb: "MariaDB SQL",
  tsql: "MS SQL",
  sqlserver: "MS SQL",
  oracle: "PLSQL",
  shellscript: "Shell",
};

/** The mode a comment's language id names. */
export function commentMode(id: string, resolve: LanguageResolver): Language | LanguageDescription | null {
  return resolve(IDEA_IDS[id.toLowerCase()] ?? id);
}

/** The ids completed after `language=`. */
export const LANGUAGE_IDS = [
  "SQL",
  "PostgreSQL",
  "MySQL",
  "MariaDB",
  "SQLite",
  "TSQL",
  "PLSQL",
  "JSON",
  "YAML",
  "XML",
  "HTML",
  "CSS",
  "JavaScript",
  "TypeScript",
  "GraphQL",
  "Markdown",
  "Shell",
  "Groovy",
  "Kotlin",
  "Java",
  "Python",
  "Lua",
  "TOML",
];

/** The id a `language=` comment names. */
function commentLanguageId(comment: SyntaxNode, input: Input): string | null {
  return LANGUAGE_COMMENT.exec(input.read(comment.from, Math.min(comment.to, comment.from + 200)))?.[1] ?? null;
}

const ESCAPE = /\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[0-7]{1,3}|[\s\S])/g;

/** A one-character-quoted literal's text between its quotes, without escape sequences. */
export function quotedContent(literal: SyntaxNode, input: Input): { from: number; to: number }[] {
  const raw = input.read(literal.from, literal.to);
  const from = literal.from + 1;
  const to = raw.length >= 2 && raw.endsWith(raw[0]!) ? literal.to - 1 : literal.to;
  const out: { from: number; to: number }[] = [];
  let start = from;
  for (const m of input.read(from, to).matchAll(ESCAPE)) {
    const at = from + m.index;
    if (at > start) out.push({ from: start, to: at });
    start = at + m[0].length;
  }
  if (to > start) out.push({ from: start, to });
  return out;
}

/** The parser for a mode; a mode still loading skips until it is ready, then the editor parses again. */
function modeParser(mode: Language | LanguageDescription): Parser {
  if (!(mode instanceof LanguageDescription)) return mode.parser;
  return mode.support ? mode.support.language.parser : ParseContext.getSkippingParser(mode.load());
}

function firstLiteral(node: SyntaxNode, host: CommentHost): SyntaxNode | null {
  if (host.literals.has(node.name)) return node;
  if (host.opaque.has(node.name)) return null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (COMMENTS.has(child.name)) continue;
    const found = firstLiteral(child, host);
    if (found) return found;
  }
  return null;
}

function isJoin(node: SyntaxNode, host: CommentHost, input: Input): boolean {
  return host.joins.has(node.name) && (!host.canJoin || host.canJoin(node, input));
}

function joinedLiterals(node: SyntaxNode, host: CommentHost, input: Input, out: SyntaxNode[] = []): SyntaxNode[] {
  if (host.literals.has(node.name)) out.push(node);
  else if (isJoin(node, host, input))
    for (let child = node.firstChild; child; child = child.nextSibling) joinedLiterals(child, host, input, out);
  return out;
}

/** The `language=` comment right before a node, its id and the literals of the fragment that follows. */
export function commentFragment(
  ref: SyntaxNodeRef,
  input: Input,
  host: CommentHost,
): { comment: SyntaxNode; id: string; literals: SyntaxNode[] } | null {
  // Called for every node on each parse: rule out the rest before materializing the node.
  if (!host.targets.has(ref.name)) return null;
  const node = ref.node;
  if (host.canTarget && !host.canTarget(node, input)) return null;
  const comment = host.commentBefore ? host.commentBefore(node) : node.prevSibling;
  if (!comment || !COMMENTS.has(comment.name)) return null;
  const id = commentLanguageId(comment, input);
  if (!id) return null;
  const literals = fragmentLiterals(node, input, host);
  return literals && { comment, id, literals };
}

/** The literals a `language=` comment right before `node` names. */
export function fragmentLiterals(node: SyntaxNode, input: Input, host: CommentHost): SyntaxNode[] | null {
  const literal = firstLiteral(node, host);
  return literal && literalsJoinedTo(literal, node.from, input, host);
}

/** The literals of the fragment `literal` is in, joined from `from` on. */
export function literalsJoinedTo(literal: SyntaxNode, from: number, input: Input, host: CommentHost): SyntaxNode[] {
  let root = literal;
  while (root.parent && root.parent.from >= from && isJoin(root.parent, host, input)) root = root.parent;
  return joinedLiterals(root, host, input);
}

/**
 * The start of `node`, unless the parser puts a comment there outside the node's parent, or in the
 * code before it that it could not read.
 */
export function commentStart(node: SyntaxNode): number | null {
  const { parent } = node;
  for (let before = node.prevSibling; before; before = before.lastChild) if (before.type.isError) return null;
  return parent && !parent.type.isTop && parent.from === node.from ? null : node.from;
}

/** The nested parse for a node right after a `language=` comment, mounted on that node. */
export function commentInjection(host: CommentHost, resolve: LanguageResolver) {
  return (ref: SyntaxNodeRef, input: Input): NestedParse | null => {
    const fragment = commentFragment(ref, input, host);
    if (!fragment) return null;
    const { id } = fragment;
    const overlay = fragment.literals.flatMap((l) => host.content(l, input));
    if (!overlay.length) return null;
    const own = host.own?.(id.toLowerCase());
    if (own) return { parser: own, overlay };
    const mode = commentMode(id, resolve);
    return mode ? { parser: modeParser(mode), overlay } : null;
  };
}

/** A host's language data: what `language=` completes, and what Inject language works with. */
export function commentLanguageData(host: CommentHost, ids: readonly string[] = LANGUAGE_IDS) {
  return { openideaCompletion: languageIdCompletion(ids), languageComments: { host, ids } };
}

/** A string and where its `language=` comment goes, from a mode without nodes to find them by (`commentedStringAt`). */
export interface CommentedString {
  /** The comment it has. */
  comment: { from: number; to: number } | null;
  /** The start of the code on a line that can take the comment above it. */
  above: number | null;
  /** The start of the string. */
  before: number;
}

/** Completes the language id after `language=` in a comment. */
export function languageIdCompletion(ids: readonly string[]): CompletionSource {
  return (ctx) => {
    const node = syntaxTree(ctx.state).resolveInner(ctx.pos, -1);
    if (!COMMENTS.has(node.name)) return null;
    const typed = /^(?:\/\/|\/\*+|#)\s*language\s*=\s*([\w.+#-]*)$/.exec(ctx.state.sliceDoc(node.from, ctx.pos))?.[1];
    if (typed === undefined) return null;
    return {
      from: ctx.pos - typed.length,
      options: ids.map((label) => ({ label, type: "constant" })),
      validFor: /^[\w.+#-]*$/,
    };
  };
}
