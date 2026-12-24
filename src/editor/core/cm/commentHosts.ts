/**
 * `language=` comments (`languageComments.ts`) in Python (`# language=sql`), Go, Rust, C, C++,
 * PHP and YAML — the hosts whose grammars come from CodeMirror as they are.
 */
import { Language, LRLanguage, LanguageSupport } from "@codemirror/language";
import { parseMixed, Parser, TreeFragment, type Input, type SyntaxNode } from "@lezer/common";
import {
  commentInjection,
  commentLanguageData,
  commentStart,
  quotedContent,
  type CommentHost,
  type LanguageResolver,
} from "./languageComments";

type Range = { from: number; to: number };

const ESCAPE = /\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[0-7]{1,3}|[\s\S])/g;
const CPP_ESCAPE = /\\(?:U[0-9a-fA-F]{8}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]+|[0-7]{1,3}|[\s\S])/g;
const PHP_DOUBLE_ESCAPE = /\\(?:[nrtvef\\$"]|x[0-9a-fA-F]{1,2}|u\{[0-9a-fA-F]+\}|[0-7]{1,3})/g;
const PHP_SINGLE_ESCAPE = /\\['\\]/g;
const PYTHON_PREFIX = /^[a-zA-Z]*/;
const CPP_STRING_PREFIX = /^(?:u8|[LuU])?"/;
const CPP_RAW_STRING = /^(?:u8|[LuU])?R"([^()\s\\]*)\(/;
const PHP_HEREDOC_OPEN = /^[bB]?<<<[ \t]*(['"]?)([A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)\1[ \t]*\r?\n/;

/** `from`..`to` without the escape sequences matching `pattern` in it. */
function withoutEscapes(input: Input, from: number, to: number, pattern: RegExp = ESCAPE): Range[] {
  const out: Range[] = [];
  let start = from;
  for (const m of input.read(from, to).matchAll(pattern)) {
    const at = from + m.index;
    if (at > start) out.push({ from: start, to: at });
    start = at + m[0].length;
  }
  if (to > start) out.push({ from: start, to });
  return out;
}

/** `ranges` minus the children of `node` (all children when `hole` is omitted, else only those named `hole`). */
function minusChildren(ranges: Range[], node: SyntaxNode, hole?: string): Range[] {
  let out = ranges;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (hole !== undefined && child.name !== hole) continue;
    const { from, to } = child;
    out = out.flatMap((r) =>
      r.to <= from || r.from >= to
        ? [r]
        : [...(r.from < from ? [{ from: r.from, to: from }] : []), ...(r.to > to ? [{ from: to, to: r.to }] : [])],
    );
  }
  return out;
}

/** Splits `text` into per-line ranges, skipping up to `indent` leading spaces or an exact `prefix` of spaces/tabs. */
function dedentedLines(text: string, baseOffset: number, indent: number | string): Range[] {
  const out: Range[] = [];
  let lineStart = 0;
  while (lineStart < text.length) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? text.length : nl + 1;
    let contentStart = lineStart;
    if (typeof indent === "string") {
      let skipped = 0;
      while (
        skipped < indent.length &&
        contentStart < lineEnd &&
        text.charCodeAt(contentStart) === indent.charCodeAt(skipped)
      ) {
        contentStart++;
        skipped++;
      }
    } else if (indent > 0) {
      let skipped = 0;
      while (skipped < indent && contentStart < lineEnd && text.charCodeAt(contentStart) === 0x20) {
        contentStart++;
        skipped++;
      }
    }
    if (lineEnd > contentStart) {
      out.push({ from: baseOffset + contentStart, to: baseOffset + lineEnd });
    }
    lineStart = lineEnd;
  }
  return out;
}

/** Index of the closing unescaped `quote` in `raw` starting at `start`, or `raw.length` when unclosed. */
function findClosingQuote(raw: string, start: number, quote: string): number {
  const quoteCode = quote.charCodeAt(0);
  for (let i = start; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (ch === 0x5c) {
      i++;
      continue;
    }
    if (ch === quoteCode) return i;
  }
  return raw.length;
}

/** The text of a Python string between its quotes (`'`, `"`, `'''`, `"""`), after the `r`/`b`/`f` prefix. */
function pythonContent(literal: SyntaxNode, input: Input): Range[] {
  const raw = input.read(literal.from, literal.to);
  const prefix = PYTHON_PREFIX.exec(raw)![0];
  const quote = raw[prefix.length];
  if (quote !== '"' && quote !== "'") return [];
  const length = raw.startsWith(quote.repeat(3), prefix.length) && raw.length >= prefix.length + 6 ? 3 : 1;
  const from = literal.from + prefix.length + length;
  const closed = raw.endsWith(quote.repeat(length)) && raw.length >= prefix.length + 2 * length;
  const to = closed ? literal.to - length : literal.to;
  if (to <= from) return [];
  const verbatim = /r/i.test(prefix);
  const text = verbatim ? [{ from, to }] : withoutEscapes(input, from, to);
  return minusChildren(text, literal, "FormatReplacement");
}

const PYTHON: CommentHost = {
  targets: new Set([
    "AssignStatement",
    "UpdateStatement",
    "ExpressionStatement",
    "ReturnStatement",
    "String",
    "FormatString",
    "ContinuedString",
  ]),
  literals: new Set(["String", "FormatString"]),
  joins: new Set(["ContinuedString", "BinaryExpression", "ParenthesizedExpression"]),
  opaque: new Set(["Body", "LambdaExpression"]),
  content: pythonContent,
};

/** A Go interpreted `"…"` string without its escapes, or a raw `` `…` `` string as it is. */
function goContent(literal: SyntaxNode, input: Input): Range[] {
  if (input.read(literal.from, literal.from + 1) !== "`") return quotedContent(literal, input);
  const closed = literal.to - literal.from >= 2 && input.read(literal.to - 1, literal.to) === "`";
  const to = closed ? literal.to - 1 : literal.to;
  return to > literal.from + 1 ? [{ from: literal.from + 1, to }] : [];
}

const GO: CommentHost = {
  targets: new Set([
    "ConstDecl",
    "VarDecl",
    "ConstSpec",
    "VarSpec",
    "Assignment",
    "ExprStatement",
    "ReturnStatement",
    "GoStatement",
    "DeferStatement",
    "String",
  ]),
  literals: new Set(["String"]),
  joins: new Set(["BinaryExpression", "ParenthesizedExpr"]),
  opaque: new Set(["Block", "FunctionLiteral", "StructBody"]),
  content: goContent,
};

const RAW_STRING = /^r(#*)"/;

/** A Rust `"…"` string without its escapes, or the text of an `r#"…"#` raw string. */
function rustContent(literal: SyntaxNode, input: Input): Range[] {
  if (literal.name === "String") return quotedContent(literal, input);
  const raw = input.read(literal.from, literal.to);
  const open = RAW_STRING.exec(raw);
  if (!open) return [];
  const close = `"${open[1]}`;
  const from = literal.from + open[0].length;
  const to =
    raw.length >= open[0].length + close.length && raw.endsWith(close) ? literal.to - close.length : literal.to;
  return to > from ? [{ from, to }] : [];
}

const RUST: CommentHost = {
  targets: new Set(["ConstItem", "StaticItem", "LetDeclaration", "ExpressionStatement", "String", "RawString"]),
  literals: new Set(["String", "RawString"]),
  joins: new Set(["BinaryExpression", "ParenthesizedExpression"]),
  opaque: new Set(["Block", "DeclarationList", "ClosureExpression"]),
  content: rustContent,
};

/** A C / C++ string (`"…"`, `u8"…"`, `L"…"`, user-defined literals) or raw string (`R"d(…)d"`). */
function cppContent(literal: SyntaxNode, input: Input): Range[] {
  const raw = input.read(literal.from, literal.to);
  if (literal.name === "RawString") {
    const open = CPP_RAW_STRING.exec(raw);
    if (!open) return [];
    const bodyStart = open[0].length;
    const close = `)${open[1]}"`;
    const closeIdx = raw.indexOf(close, bodyStart);
    const bodyEnd = closeIdx >= 0 ? closeIdx : raw.length;
    return bodyEnd > bodyStart ? [{ from: literal.from + bodyStart, to: literal.from + bodyEnd }] : [];
  }
  const open = CPP_STRING_PREFIX.exec(raw);
  if (!open) return [];
  const bodyStart = open[0].length;
  const bodyEnd = findClosingQuote(raw, bodyStart, '"');
  if (bodyEnd <= bodyStart) return [];
  return withoutEscapes(input, literal.from + bodyStart, literal.from + bodyEnd, CPP_ESCAPE);
}

const isCppPlus = (node: SyntaxNode, input: Input) => {
  if (node.name !== "BinaryExpression") return true;
  const op = node.getChild("ArithOp");
  return !!op && input.read(op.from, op.to) === "+";
};

const CPP: CommentHost = {
  targets: new Set([
    "Declaration",
    "FieldDeclaration",
    "ExpressionStatement",
    "ReturnStatement",
    "String",
    "RawString",
    "ConcatenatedString",
    "UserDefinedLiteral",
    "BinaryExpression",
  ]),
  literals: new Set(["String", "RawString"]),
  joins: new Set(["ConcatenatedString", "UserDefinedLiteral", "BinaryExpression", "ParenthesizedExpression"]),
  canTarget: isCppPlus,
  canJoin: isCppPlus,
  opaque: new Set(["CompoundStatement", "FieldDeclarationList", "LambdaExpression", "EnumeratorList"]),
  content: cppContent,
};

/** A PHP `'…'`, `"…"` (excluding `$var` / `{…}` interpolations), heredoc or nowdoc literal. */
function phpContent(literal: SyntaxNode, input: Input): Range[] {
  const raw = input.read(literal.from, literal.to);
  if (literal.name === "HeredocString") {
    const open = PHP_HEREDOC_OPEN.exec(raw);
    if (!open) return [];
    const isNowdoc = open[1] === "'";
    const label = open[2]!;
    const bodyStart = open[0].length;
    let bodyEnd = raw.length;
    let closingPrefix = "";
    const lastNl = raw.lastIndexOf("\n");
    if (lastNl >= bodyStart - 1) {
      const tail = raw.slice(lastNl + 1);
      if (tail.trim() === label) {
        let indentEnd = 0;
        while (
          indentEnd < tail.length &&
          (tail.charCodeAt(indentEnd) === 0x20 || tail.charCodeAt(indentEnd) === 0x09)
        ) {
          indentEnd++;
        }
        closingPrefix = tail.slice(0, indentEnd);
        bodyEnd = lastNl > bodyStart && raw.charCodeAt(lastNl - 1) === 0x0d ? lastNl - 1 : lastNl;
      }
    }
    if (bodyEnd <= bodyStart) return [];
    const body = raw.slice(bodyStart, bodyEnd);
    const lines =
      closingPrefix.length > 0
        ? dedentedLines(body, literal.from + bodyStart, closingPrefix)
        : [{ from: literal.from + bodyStart, to: literal.from + bodyEnd }];
    if (isNowdoc) return lines;
    const unescaped = lines.flatMap((r) => withoutEscapes(input, r.from, r.to, PHP_DOUBLE_ESCAPE));
    return minusChildren(unescaped, literal);
  }
  const prefixLen = raw.length > 0 && (raw[0] === "b" || raw[0] === "B") ? 1 : 0;
  const quote = raw[prefixLen];
  if (quote !== '"' && quote !== "'") return [];
  const bodyStart = prefixLen + 1;
  const bodyEnd = raw.length >= bodyStart + 1 && raw.endsWith(quote) ? raw.length - 1 : raw.length;
  if (bodyEnd <= bodyStart) return [];
  const from = literal.from + bodyStart;
  const to = literal.from + bodyEnd;
  if (quote === "'") return withoutEscapes(input, from, to, PHP_SINGLE_ESCAPE);
  return minusChildren(withoutEscapes(input, from, to, PHP_DOUBLE_ESCAPE), literal);
}

const isPhpConcat = (node: SyntaxNode) => node.name !== "BinaryExpression" || !!node.getChild("ConcatOp");

const PHP: CommentHost = {
  targets: new Set([
    "ExpressionStatement",
    "ReturnStatement",
    "ConstDeclaration",
    "PropertyDeclaration",
    "EchoStatement",
    "ThrowExpression",
    "String",
    "HeredocString",
    "BinaryExpression",
  ]),
  literals: new Set(["String", "HeredocString"]),
  joins: new Set(["BinaryExpression", "ParenthesizedExpression"]),
  canTarget: isPhpConcat,
  canJoin: isPhpConcat,
  opaque: new Set(["Block", "DeclarationList", "FunctionExpression", "ArrowFunction", "MatchBlock"]),
  content: phpContent,
};

/** Leading `# language=…` comment before a YAML `Pair`, scalar value, or sequence `Item`. */
function yamlCommentBefore(node: SyntaxNode): SyntaxNode | null {
  const prev = node.prevSibling;
  if (!prev) {
    // Before the first pair of a long mapping, the parser may leave the comment outside the mapping.
    const outside = node.name === "Pair" && node.parent?.name === "BlockMapping" ? node.parent.prevSibling : null;
    return outside?.name === "Comment" ? outside : null;
  }
  if (prev.name === "Comment") return prev;
  if (node.name === "Item" && prev.name === "-") {
    const beforeDash = prev.prevSibling;
    if (beforeDash) return beforeDash.name === "Comment" ? beforeDash : null;
    // The first item's `# language=…` sits right before `BlockSequence`, or before `Document` in
    // a sequence-rooted file without `---`.
    const seq = node.parent;
    if (seq?.name !== "BlockSequence") return null;
    return seq.prevSibling ?? (seq.parent?.name === "Document" ? seq.parent.prevSibling : null);
  }
  return null;
}

/** Before the `-` of an `Item`; a comment before the first `Pair` belongs to the mapping. */
function yamlCommentStart(node: SyntaxNode): number | null {
  if (node.name === "Item") return node.prevSibling?.name === "-" ? node.prevSibling.from : null;
  return node.parent?.name === "BlockMapping" ? node.from : commentStart(node);
}

const YAML_TARGETS = new Set(["Pair", "Item", "BlockLiteral", "QuotedLiteral", "Literal", "Anchored", "Tagged"]);

/**
 * Prevents `@lezer/common`'s incremental fragment reuse from skipping a YAML `Item`, `Pair`, or
 * scalar whose preceding `# language=…` comment (separated by `-` or whitespace) was just edited
 * or deleted.
 */
function wrapYamlIncremental(inner: Parser): Parser {
  return new (class extends Parser {
    createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly Range[]) {
      if (!fragments.length) return inner.createParse(input, fragments, ranges);
      let adjusted: TreeFragment[] | null = null;
      for (let i = 0; i < fragments.length; i++) {
        const frag = fragments[i]!;
        if (!frag.openStart) continue;
        // If `frag.from` lands inside an edited (or freshly `#`-prefixed) comment line, jump past
        // the end of that line before scanning across whitespace and any `-` marker to the next YAML target.
        const startNode = frag.tree.resolve(frag.from + frag.offset, -1);
        let scanStart =
          startNode.name === "Comment" ? Math.max(frag.from, Math.min(frag.to, startNode.to - frag.offset)) : frag.from;
        if (scanStart === frag.from && frag.from > 0) {
          const lookback = input.read(Math.max(0, frag.from - 512), frag.from);
          const lineStart = lookback.lastIndexOf("\n") + 1;
          if (/^[ \t]*#/.test(lookback.slice(lineStart))) {
            const rest = input.read(frag.from, Math.min(frag.to, frag.from + 4096));
            const nl = rest.indexOf("\n");
            scanStart = nl < 0 ? Math.min(frag.to, frag.from + rest.length) : frag.from + nl + 1;
          }
        }
        const maxScan = Math.min(frag.to, scanStart + 4096);
        const slice = input.read(scanStart, maxScan);
        let pos = 0;
        let sawDash = false;
        while (pos < slice.length) {
          const ch = slice.charCodeAt(pos);
          if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
            pos++;
          } else if (ch === 0x23) {
            const nl = slice.indexOf("\n", pos);
            pos = nl < 0 ? slice.length : nl + 1;
          } else if (
            !sawDash &&
            ch === 0x2d &&
            (pos + 1 === slice.length ||
              slice.charCodeAt(pos + 1) === 0x20 ||
              slice.charCodeAt(pos + 1) === 0x09 ||
              slice.charCodeAt(pos + 1) === 0x0a ||
              slice.charCodeAt(pos + 1) === 0x0d)
          ) {
            sawDash = true;
            pos++;
          } else {
            break;
          }
        }
        const probeDoc = scanStart + pos;
        const probeOld = probeDoc + frag.offset;
        // Pick the outermost YAML target that starts at or after `frag.from` (e.g. `Item` for
        // `- |` or `-\n  |`, `Pair` for `# ...\nkey: |`, or `BlockLiteral` for `key:\n  # ...\n  |`).
        let target: SyntaxNode | null = null;
        for (let cur: SyntaxNode | null = frag.tree.resolve(probeOld, 1); cur; cur = cur.parent) {
          const nodeFrom = cur.from - frag.offset;
          if (nodeFrom < frag.from) break;
          if (YAML_TARGETS.has(cur.name)) target = cur;
        }
        if (!target) continue;
        const targetFrom = target.from - frag.offset;
        if (targetFrom >= frag.to) continue;
        // Advance `frag.from` by 1 byte inside the target so neither LRParser nor MixedParse reuses it verbatim.
        const nextFrom = Math.min(frag.to, targetFrom + 1);
        if (nextFrom <= frag.from) continue;
        adjusted ??= fragments.slice();
        adjusted[i] = new TreeFragment(nextFrom, frag.to, frag.tree, frag.offset, true, frag.openEnd);
      }
      return inner.createParse(input, adjusted ?? fragments, ranges);
    }
  })();
}

/** A YAML block scalar (`|` / `>`), quoted string (`'…'` / `"…"`), or plain scalar value. */
function yamlContent(literal: SyntaxNode, input: Input): Range[] {
  if (literal.name === "BlockLiteral") {
    const content = literal.getChild("BlockLiteralContent");
    if (!content || content.to <= content.from) return [];
    const raw = input.read(content.from, content.to);
    // Compute the common leading-space indentation across non-empty lines so indentation-sensitive
    // embedded languages (e.g. Python, YAML) parse cleanly inside `|` / `>` block scalars.
    let minIndent = Number.POSITIVE_INFINITY;
    let lineStart = 0;
    while (lineStart < raw.length) {
      const nl = raw.indexOf("\n", lineStart);
      const lineEnd = nl < 0 ? raw.length : nl;
      let s = lineStart;
      while (s < lineEnd && raw.charCodeAt(s) === 0x20) s++;
      if (s < lineEnd && raw.charCodeAt(s) !== 0x0d) minIndent = Math.min(minIndent, s - lineStart);
      lineStart = nl < 0 ? raw.length : nl + 1;
    }
    const indent = Number.isFinite(minIndent) ? minIndent : 0;
    return dedentedLines(raw, content.from, indent);
  }
  if (literal.name === "QuotedLiteral") {
    const raw = input.read(literal.from, literal.to);
    const quote = raw[0];
    if (quote === '"') {
      const bodyEnd = findClosingQuote(raw, 1, '"');
      return bodyEnd > 1 ? withoutEscapes(input, literal.from + 1, literal.from + bodyEnd) : [];
    }
    if (quote === "'") {
      // YAML single-quoted strings have no backslash escapes; `''` represents a literal `'`.
      const bodyEnd = raw.length >= 2 && raw.endsWith("'") ? raw.length - 1 : raw.length;
      if (bodyEnd <= 1) return [];
      const out: Range[] = [];
      let start = 1;
      for (let i = 1; i < bodyEnd; i++) {
        if (raw.charCodeAt(i) === 0x27 && raw.charCodeAt(i + 1) === 0x27) {
          // Include the first `'`, skip the second `'` so the embedded parser sees a single `'`.
          out.push({ from: literal.from + start, to: literal.from + i + 1 });
          i++;
          start = i + 1;
        }
      }
      if (bodyEnd > start) out.push({ from: literal.from + start, to: literal.from + bodyEnd });
      return out;
    }
    return [];
  }
  return literal.to > literal.from ? [{ from: literal.from, to: literal.to }] : [];
}

const YAML: CommentHost = {
  targets: YAML_TARGETS,
  literals: new Set(["BlockLiteral", "QuotedLiteral", "Literal"]),
  joins: new Set(),
  opaque: new Set(["Key", "BlockMapping", "BlockSequence", "FlowMapping", "FlowSequence"]),
  commentBefore: yamlCommentBefore,
  commentStart: yamlCommentStart,
  wrapParser: wrapYamlIncremental,
  content: yamlContent,
};

/** The hosts, by the name of the mode that parses them. */
export const COMMENT_HOSTS: Readonly<Record<string, CommentHost>> = {
  Python: PYTHON,
  Go: GO,
  Rust: RUST,
  C: CPP,
  "C++": CPP,
  PHP: PHP,
  YAML: YAML,
};

/** `support` that also parses the strings named by a `language=` comment, and completes their language id. */
export function withCommentInjections(support: LanguageSupport, host: CommentHost, resolve: LanguageResolver) {
  const configured = (support.language as LRLanguage).configure({
    wrap: parseMixed(commentInjection(host, resolve)),
  });
  const language = host.wrapParser
    ? new Language(configured.data, host.wrapParser(configured.parser), [], configured.name)
    : configured;
  return new LanguageSupport(language, [support.support, language.data.of(commentLanguageData(host))]);
}
