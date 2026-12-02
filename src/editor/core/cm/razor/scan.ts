/**
 * The Razor layer of a `.cshtml` / `.razor` file, split the way ASP.NET Core's Razor parser
 * splits it: markup (`Text`), C# (`CSharp`) and the Razor syntax that switches between them.
 *
 * - `@` starts C#: an implicit expression (`@Model.Items[0].Name`, `@await Html.PartialAsync("x")`),
 *   an explicit one (`@(a + b)`), a code block (`@{ … }`), a statement with C# bodies (`@if (…) { … }
 *   else { … }`, `@foreach`, `@using (…)`, `@try`/`catch`, `@do … while`), a directive (`@model T`,
 *   `@inject T Name`, `@page "/x"`, `@addTagHelper *, Asm`), a section (`@section Name { markup }`) or
 *   a `@code` / `@functions` block. `@* … *@` is a Razor comment, `@@` an escaped `@`, and an `@`
 *   right after a letter or digit is text (an e-mail address).
 * - In a code body, markup starts where a statement can (`{ <p>@x</p> }`, `case 1: <li/>`), at
 *   `@:` (the rest of the line) and at `<text>`; it ends with the element it opened.
 * - In a start tag, `@onclick=`, `@bind-Value`, `@ref`… are attribute names (component directive
 *   attributes); `@(cond ? "checked" : "")` is an expression.
 *
 * Containers (`Expression`, `CodeBlock`, `Statement`, `Directive`) each hold one piece of C#: their
 * `CSharp` leaves, also those in their brace `Block`s, but not those in the `Markup` inside them.
 * Every `Text` leaf, wherever it is, belongs to the one HTML document of the file.
 */

export type RazorNodeName =
  | "Document"
  | "Text"
  | "CSharp"
  | "Transition"
  | "MarkupTransition"
  | "RazorComment"
  | "DirectiveName"
  | "DirectiveValue"
  | "Expression"
  | "CodeBlock"
  | "Statement"
  | "Directive"
  | "Markup"
  | "Block"
  | "{"
  | "}"
  | "("
  | ")";

export interface RazorNode {
  name: RazorNodeName;
  from: number;
  to: number;
  /** Empty for a leaf. */
  children: RazorNode[];
  /** `Markup`: its element (or `@:` line) ended, rather than the text. */
  closed?: boolean;
}

/** `@keyword (…) { … }`: statements whose bodies are code. `using` only when a `(` follows. */
const STATEMENTS = new Set(["if", "for", "foreach", "while", "switch", "lock", "using", "do", "try"]);
/** Keywords whose body follows a parenthesized header. */
const HEADER_KEYWORDS = new Set(["if", "for", "foreach", "while", "switch", "lock", "using", "catch"]);
/** Directives that take the rest of their line. */
const LINE_DIRECTIVES = new Set([
  "addTagHelper",
  "attribute",
  "implements",
  "inherits",
  "inject",
  "layout",
  "model",
  "namespace",
  "page",
  "preservewhitespace",
  "removeTagHelper",
  "rendermode",
  "tagHelperPrefix",
  "typeparam",
  "using",
]);
/** Directives whose value is not C# (`@addTagHelper *, Microsoft.AspNetCore.Mvc.TagHelpers`). */
const STRING_DIRECTIVES = new Set(["addTagHelper", "removeTagHelper", "tagHelperPrefix"]);
/** Component directive attributes (`@onclick`, `@bind-Value:event`, `@ref`); others take `=` after the name. */
const DIRECTIVE_ATTRIBUTE =
  /^(?:on\w+|bind(?:-[\w.]+)?|ref|key|attributes|formname|rendermode|preservewhitespace)(?::[\w-]+)?$/;

/** Elements without an end tag. */
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
/** Elements whose content is not markup: `<` in them starts no tag (Razor still runs in them). */
const RAW = new Set(["script", "style", "textarea", "title"]);

const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
const isAsciiLetter = (c: string | undefined) => !!c && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z"));
const isAsciiDigit = (c: string | undefined) => !!c && c >= "0" && c <= "9";
const IDENT_START = /[\p{L}\p{Nl}_]/u;
const IDENT_PART = /[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}\p{Cf}]/u;
export const isIdentStart = (c: string | undefined) =>
  !!c && (isAsciiLetter(c) || c === "_" || (c > "\x7f" && IDENT_START.test(c)));
const isIdentPart = (c: string | undefined) =>
  !!c && (isAsciiLetter(c) || isAsciiDigit(c) || c === "_" || (c > "\x7f" && IDENT_PART.test(c)));
const isTagStart = isAsciiLetter;
const isTagChar = (c: string | undefined) =>
  !!c && !isSpace(c) && c !== "/" && c !== ">" && c !== "<" && c !== '"' && c !== "'" && c !== "=";
const isAttrNameChar = (c: string | undefined) =>
  !!c && !isSpace(c) && c !== "/" && c !== ">" && c !== '"' && c !== "'" && c !== "=";

const enum Mode {
  Content,
  Tag,
  Value,
  Unquoted,
  Comment,
  Declaration,
}

/** Where a run of markup ends. */
type Until = "eof" | "section" | "element" | "line";

/**
 * Nesting deeper than this (an unclosed construct per line of a long file) is read as text or
 * C#, so the recursion stays bounded.
 */
const MAX_DEPTH = 160;

class Builder {
  private readonly stack: RazorNode[];

  constructor(length: number) {
    this.stack = [{ name: "Document", from: 0, to: length, children: [] }];
  }

  get root(): RazorNode {
    return this.stack[0]!;
  }

  leaf(name: RazorNodeName, from: number, to: number) {
    if (to <= from) return;
    const children = this.stack[this.stack.length - 1]!.children;
    const last = children[children.length - 1];
    if (last && last.name === name && last.to === from && (name === "Text" || name === "CSharp")) last.to = to;
    else children.push({ name, from, to, children: [] });
  }

  open(name: RazorNodeName, from: number) {
    const node: RazorNode = { name, from, to: from, children: [] };
    this.stack[this.stack.length - 1]!.children.push(node);
    this.stack.push(node);
  }

  close(to: number, closed?: boolean) {
    const node = this.stack.pop()!;
    node.to = to;
    if (closed !== undefined) node.closed = closed;
  }
}

class Scanner {
  private readonly b: Builder;
  private readonly n: number;
  private depth = 0;
  /** Whether the last run of markup ended with its element or line, rather than the text. */
  private closed = false;

  constructor(private readonly s: string) {
    this.n = s.length;
    this.b = new Builder(s.length);
  }

  run(): RazorNode {
    this.markup(0, "eof");
    return this.b.root;
  }

  // ---- helpers ----

  private identEnd(i: number): number {
    while (i < this.n && isIdentPart(this.s[i])) i++;
    return i;
  }

  /** `i` past spaces and tabs (not line breaks). */
  private skipBlanks(i: number): number {
    while (this.s[i] === " " || this.s[i] === "\t") i++;
    return i;
  }

  /** `i` past white space, line breaks included. */
  private skipSpace(i: number): number {
    while (isSpace(this.s[i])) i++;
    return i;
  }

  /** `i` past white space and C# comments. */
  private skipTrivia(i: number): number {
    for (;;) {
      i = this.skipSpace(i);
      if (this.s.startsWith("//", i)) i = this.lineEnd(i);
      else if (this.s.startsWith("/*", i)) {
        const end = this.s.indexOf("*/", i + 2);
        i = end < 0 ? this.n : end + 2;
      } else return i;
    }
  }

  /** The index of the line break ending the line of `i` (or the end). */
  private lineEnd(i: number): number {
    const end = this.s.indexOf("\n", i);
    return end < 0 ? this.n : end;
  }

  private wordAt(i: number): string {
    return isIdentStart(this.s[i]) ? this.s.slice(i, this.identEnd(i)) : "";
  }

  /** Indentation (columns, a tab counting 4) of the line holding `i`. */
  private indentOf(i: number): number {
    let start = i;
    while (start > 0 && this.s[start - 1] !== "\n") start--;
    let col = 0;
    for (let j = start; this.s[j] === " " || this.s[j] === "\t"; j++) col += this.s[j] === "\t" ? 4 : 1;
    return col;
  }

  // ---- C# ----

  /**
   * Past the C# string or character literal at `i` (`"…"`, `@"…"`, `$"…{x}…"`, `$@"…"`, `"""…"""`,
   * `'x'`); `i` + 1 when only a `$` / `@` is there.
   */
  private skipString(i: number): number {
    const s = this.s,
      n = this.n;
    if (s[i] === "'") {
      let j = i + 1;
      j += s[j] === "\\" ? 2 : 1;
      while (j < n && j < i + 12 && s[j] !== "'" && s[j] !== "\n") j++;
      return s[j] === "'" ? j + 1 : j;
    }
    let j = i,
      interpolated = false,
      verbatim = false;
    for (;;) {
      if (s[j] === "$") interpolated = true;
      else if (s[j] === "@") verbatim = true;
      else break;
      j++;
    }
    if (s[j] !== '"') return Math.max(j, i + 1);
    let quotes = 0;
    while (s[j + quotes] === '"') quotes++;
    if (!verbatim && quotes >= 3) {
      const end = s.indexOf('"'.repeat(quotes), j + quotes);
      return end < 0 ? n : end + quotes;
    }
    if (!verbatim && quotes === 2) return j + 2;
    for (j++; j < n; ) {
      const c = s[j];
      if (verbatim) {
        if (c === '"') {
          if (s[j + 1] !== '"') return j + 1;
          j += 2;
          continue;
        }
      } else {
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === '"') return j + 1;
        if (c === "\n") return j;
      }
      if (interpolated && c === "{") {
        if (s[j + 1] === "{") {
          j += 2;
          continue;
        }
        j = this.skipCode(j + 1, "}");
        if (j < n) j++;
        continue;
      }
      j++;
    }
    return n;
  }

  private startsString(i: number): boolean {
    const c = this.s[i],
      d = this.s[i + 1];
    if (c === '"' || c === "'") return true;
    if (c === "$") return d === '"' || d === "@" || d === "$";
    if (c === "@") return d === '"' || (d === "$" && (this.s[i + 2] === '"' || this.s[i + 2] === "$"));
    return false;
  }

  /** The index of the `close` bracket balancing C# from `start` (strings and comments skipped), or the end. */
  private skipCode(start: number, close: string): number {
    const s = this.s,
      n = this.n;
    let depth = 0;
    for (let i = start; i < n; ) {
      const c = s[i];
      if (this.startsString(i)) {
        i = this.skipString(i);
        continue;
      }
      if (c === "/" && s[i + 1] === "/") {
        i = this.lineEnd(i);
        continue;
      }
      if (c === "/" && s[i + 1] === "*") {
        const end = s.indexOf("*/", i + 2);
        i = end < 0 ? n : end + 2;
        continue;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) {
          if (c === close) return i;
        } else depth--;
      }
      i++;
    }
    return n;
  }

  /**
   * C# from `start` to the unbalanced `close` bracket that ends it (not consumed), with the
   * markup, templated delegates (`@<p>…</p>`) and Razor comments in it. In `statements` (a block
   * body), markup also starts where a statement does, at `@:` and at `<text>`.
   */
  private code(start: number, close: string, statements: boolean): number {
    const s = this.s,
      n = this.n;
    // `{`, `[`, `(` and `h` for the `(` of a statement header (`if (…)`), whose `)` lets a statement follow.
    const stack: string[] = [];
    let i = start,
      from = start,
      statementStart = statements,
      header = false;
    const flush = (to: number) => this.b.leaf("CSharp", from, to);
    const atStatementLevel = () =>
      statements && this.depth < MAX_DEPTH && (stack.length === 0 || stack[stack.length - 1] === "{");
    while (i < n) {
      const c = s[i];
      if (isSpace(c)) {
        i++;
        continue;
      }
      if (c === "/" && s[i + 1] === "/") {
        i = this.lineEnd(i);
        continue;
      }
      if (c === "/" && s[i + 1] === "*") {
        const end = s.indexOf("*/", i + 2);
        i = end < 0 ? n : end + 2;
        continue;
      }
      if (c === "@") {
        const d = s[i + 1];
        if (d === "*") {
          flush(i);
          i = from = this.comment(i);
          continue;
        }
        if (d === ":" && atStatementLevel()) {
          flush(i);
          this.b.open("Markup", i);
          this.b.leaf("MarkupTransition", i, i + 2);
          i = from = this.markup(i + 2, "line");
          this.b.close(i, this.closed);
          statementStart = true;
          continue;
        }
        if (d === "<" && isTagStart(s[i + 2]) && this.depth < MAX_DEPTH) {
          flush(i);
          this.b.open("Markup", i);
          this.b.leaf("Transition", i, i + 1);
          i = from = this.markup(i + 1, "element");
          this.b.close(i, this.closed);
          statementStart = false;
          continue;
        }
      }
      if (this.startsString(i)) {
        i = this.skipString(i);
        statementStart = header = false;
        continue;
      }
      if (c === "<" && statementStart && atStatementLevel() && isTagStart(s[i + 1])) {
        flush(i);
        this.b.open("Markup", i);
        i = from = this.markup(i, "element");
        this.b.close(i, this.closed);
        statementStart = true;
        continue;
      }
      if (c === "(" || c === "[" || c === "{") {
        stack.push(c === "(" && header ? "h" : c);
        statementStart = c === "{";
        header = false;
        i++;
        continue;
      }
      if (c === ")" || c === "]" || c === "}") {
        if (!stack.length) {
          if (c === close) {
            flush(i);
            return i;
          }
          i++;
          statementStart = false;
          continue;
        }
        const open = stack.pop();
        statementStart = c === "}" || (c === ")" && open === "h");
        header = false;
        i++;
        continue;
      }
      if (isIdentStart(c) || c === "@") {
        // A word; after `@`, a verbatim identifier (`@class`), never a keyword.
        const verbatim = c === "@";
        const end = this.identEnd(verbatim ? i + 1 : i);
        const word = verbatim ? "" : s.slice(i, end);
        i = Math.max(end, i + 1);
        statementStart = word === "else" || word === "do" || word === "try" || word === "finally";
        header = HEADER_KEYWORDS.has(word) || word === "fixed" || word === "when";
        continue;
      }
      statementStart = c === ";" || c === ":";
      header = false;
      i++;
    }
    flush(n);
    return n;
  }

  // ---- Razor ----

  /** `@* … *@` at `at`. */
  private comment(at: number): number {
    const end = this.s.indexOf("*@", at + 2);
    const to = end < 0 ? this.n : end + 2;
    this.b.leaf("RazorComment", at, to);
    return to;
  }

  /**
   * How many characters of text the `@` at `i` starts, 0 when it starts Razor. `afterText`: the
   * character before it is text of the same run; `attrName`: it begins an attribute name in a tag.
   */
  private plainAt(i: number, afterText: boolean, attrName: boolean): number {
    const s = this.s,
      next = s[i + 1];
    if (next === "@") return 2;
    // An e-mail address (`info@example.com`).
    if (afterText && (isAsciiLetter(s[i - 1]) || isAsciiDigit(s[i - 1]))) return 1;
    if (next === "*" || next === "(" || next === "{") return 0;
    if (!isIdentStart(next)) return 1;
    if (attrName) {
      let end = i + 1;
      while (isAttrNameChar(s[end])) end++;
      if (DIRECTIVE_ATTRIBUTE.test(s.slice(i + 1, end)) || s[this.skipSpace(end)] === "=") return end - i;
    }
    return 0;
  }

  /** The Razor construct at the `@` at `at`; returns its end. */
  private razor(at: number): number {
    this.depth++;
    try {
      return this.construct(at);
    } finally {
      this.depth--;
    }
  }

  private construct(at: number): number {
    const s = this.s,
      next = s[at + 1];
    if (next === "*") return this.comment(at);
    if (next === "(") return this.explicit(at);
    if (next === "{") return this.codeBlock(at);
    const wordEnd = this.identEnd(at + 1);
    const word = s.slice(at + 1, wordEnd);
    if (STATEMENTS.has(word) && (word !== "using" || s[this.skipSpace(wordEnd)] === "(")) {
      return this.statement(at, word, wordEnd);
    }
    if ((word === "code" || word === "functions") && s[this.skipSpace(wordEnd)] === "{") {
      return this.codeDirective(at, wordEnd);
    }
    if (word === "section" && isSpace(s[wordEnd])) return this.section(at, wordEnd);
    if (LINE_DIRECTIVES.has(word) && (wordEnd === this.n || isSpace(s[wordEnd]))) {
      return this.lineDirective(at, word, wordEnd);
    }
    return this.implicit(at);
  }

  /** `@Model.Items[i].Name`, `@await Html.PartialAsync("_Nav")`, `@item?.Name!.Length`. */
  private implicit(at: number): number {
    const s = this.s,
      n = this.n;
    this.b.open("Expression", at);
    this.b.leaf("Transition", at, at + 1);
    let i = at + 1,
      from = i;
    if (s.startsWith("await", i) && (s[i + 5] === " " || s[i + 5] === "\t")) {
      const p = this.skipBlanks(i + 5);
      if (isIdentStart(s[p])) i = p;
    }
    i = this.identEnd(i);
    for (;;) {
      const c = s[i];
      if (c === "(" || c === "[") {
        this.b.leaf("CSharp", from, i + 1);
        const close = this.code(i + 1, c === "(" ? ")" : "]", false);
        from = close;
        i = close < n ? close + 1 : n;
        if (close >= n) break;
        continue;
      }
      if (c === "." && isIdentStart(s[i + 1])) i = this.identEnd(i + 1);
      else if (c === "?" && s[i + 1] === "." && isIdentStart(s[i + 2])) i = this.identEnd(i + 2);
      else if ((c === "?" || c === "!") && (s[i + 1] === "[" || (c === "!" && s[i + 1] === "."))) i++;
      else break;
    }
    this.b.leaf("CSharp", from, i);
    this.b.close(i);
    return i;
  }

  /** `@( … )`. */
  private explicit(at: number): number {
    this.b.open("Expression", at);
    this.b.leaf("Transition", at, at + 1);
    this.b.leaf("(", at + 1, at + 2);
    const close = this.code(at + 2, ")", false);
    const end = close < this.n ? close + 1 : this.n;
    this.b.leaf(")", close, end);
    this.b.close(end);
    return end;
  }

  /** `@{ … }`. */
  private codeBlock(at: number): number {
    this.b.open("CodeBlock", at);
    this.b.leaf("Transition", at, at + 1);
    this.b.leaf("{", at + 1, at + 2);
    const close = this.code(at + 2, "}", true);
    const end = close < this.n ? close + 1 : this.n;
    this.b.leaf("}", close, end);
    this.b.close(end);
    return end;
  }

  /** `@code { … }`, `@functions { … }`: class members. */
  private codeDirective(at: number, nameEnd: number): number {
    this.b.open("Directive", at);
    this.b.leaf("Transition", at, at + 1);
    this.b.leaf("DirectiveName", at + 1, nameEnd);
    const brace = this.skipSpace(nameEnd);
    this.b.leaf("{", brace, brace + 1);
    const close = this.code(brace + 1, "}", true);
    const end = close < this.n ? close + 1 : this.n;
    this.b.leaf("}", close, end);
    this.b.close(end);
    return end;
  }

  /** `@section Scripts { markup }`. */
  private section(at: number, nameEnd: number): number {
    this.b.open("Directive", at);
    this.b.leaf("Transition", at, at + 1);
    this.b.leaf("DirectiveName", at + 1, nameEnd);
    const idFrom = this.skipBlanks(nameEnd);
    const idTo = this.identEnd(idFrom);
    this.b.leaf("CSharp", idFrom, idTo);
    let end = Math.max(idTo, nameEnd);
    const brace = this.skipSpace(end);
    if (idTo > idFrom && this.s[brace] === "{") {
      this.b.leaf("{", brace, brace + 1);
      const close = this.markup(brace + 1, "section");
      end = close < this.n ? close + 1 : this.n;
      this.b.leaf("}", close, end);
    }
    this.b.close(end);
    return end;
  }

  /** `@model T`, `@inject T Name`, `@using X`, `@page "/x"`, `@addTagHelper *, Asm`: the rest of the line. */
  private lineDirective(at: number, word: string, nameEnd: number): number {
    this.b.open("Directive", at);
    this.b.leaf("Transition", at, at + 1);
    this.b.leaf("DirectiveName", at + 1, nameEnd);
    const valueFrom = this.skipBlanks(nameEnd);
    let valueTo = this.lineEnd(nameEnd);
    while (valueTo > valueFrom && isSpace(this.s[valueTo - 1])) valueTo--;
    this.b.leaf(STRING_DIRECTIVES.has(word) ? "DirectiveValue" : "CSharp", valueFrom, valueTo);
    const end = Math.max(valueTo, nameEnd);
    this.b.close(end);
    return end;
  }

  /**
   * `@if (…) { … } else if (…) { … } else { … }`, `@foreach (…) { … }`, `@using (…) { … }`,
   * `@try { … } catch (…) when (…) { … } finally { … }`, `@do { … } while (…);`. The keywords,
   * headers and braces are C#; each body is a `Block` of code.
   */
  private statement(at: number, keyword: string, keywordEnd: number): number {
    const s = this.s,
      n = this.n;
    this.b.open("Statement", at);
    this.b.leaf("Transition", at, at + 1);
    let from = at + 1,
      kw = keyword,
      i = keywordEnd;
    for (;;) {
      if (HEADER_KEYWORDS.has(kw)) {
        const paren = this.skipSpace(i);
        if (s[paren] === "(") {
          const close = this.skipCode(paren + 1, ")");
          i = close < n ? close + 1 : n;
        }
      }
      if (kw === "catch") {
        const when = this.skipSpace(i);
        if (this.wordAt(when) === "when") {
          const paren = this.skipSpace(when + 4);
          if (s[paren] === "(") {
            const close = this.skipCode(paren + 1, ")");
            i = close < n ? close + 1 : n;
          }
        }
      }
      const brace = this.skipSpace(i);
      if (s[brace] !== "{") break;
      this.b.leaf("CSharp", from, brace);
      this.b.open("Block", brace);
      this.b.leaf("CSharp", brace, brace + 1);
      const close = this.code(brace + 1, "}", true);
      i = from = close < n ? close + 1 : n;
      this.b.leaf("CSharp", close, i);
      this.b.close(i);
      if (close >= n) break;
      const next = this.skipTrivia(i);
      const word = this.wordAt(next);
      if (kw === "do") {
        if (word === "while") {
          const paren = this.skipSpace(next + 5);
          if (s[paren] === "(") {
            const end = this.skipCode(paren + 1, ")");
            i = end < n ? end + 1 : n;
            const semi = this.skipBlanks(i);
            if (s[semi] === ";") i = semi + 1;
          }
        }
        break;
      }
      if (kw === "if" && word === "else") {
        const after = next + 4;
        const iff = this.skipSpace(after);
        if (this.wordAt(iff) === "if") {
          kw = "if";
          i = iff + 2;
        } else {
          kw = "else";
          i = after;
        }
        continue;
      }
      if ((kw === "try" || kw === "catch") && (word === "catch" || word === "finally")) {
        kw = word;
        i = next + word.length;
        continue;
      }
      break;
    }
    this.b.leaf("CSharp", from, i);
    this.b.close(i);
    return i;
  }

  // ---- markup ----

  /**
   * Markup from `start`: to the end (`eof`), to the `}` closing a section (not consumed, braces
   * in text balanced), past the end of the element it starts with (`element`), or past the line
   * break (`line`, after `@:`). Razor runs everywhere in it: text, tags, attribute values,
   * comments and the content of `<script>` / `<style>`.
   */
  private markup(start: number, until: Until): number {
    const s = this.s,
      n = this.n;
    let i = start,
      from = start,
      mode = Mode.Content,
      tag = "",
      closing = false,
      quote = "",
      attrName = false,
      afterEquals = false,
      raw = "",
      braces = 0;
    const open: string[] = [];
    // An element in code that is never closed (typing `<p>` before `</p>`) ends before a
    // `}` line indented less than it, so the code around it keeps its shape.
    const indent = until === "element" ? this.indentOf(start) : 0;
    const text = (to: number) => this.b.leaf("Text", from, to);
    while (i < n) {
      const c = s[i];
      if (until === "line" && c === "\n") {
        text(i + 1);
        this.closed = true;
        return i + 1;
      }
      if (c === "@") {
        const plain = this.depth >= MAX_DEPTH ? 1 : this.plainAt(i, i > from, mode === Mode.Tag && attrName);
        if (plain) {
          i += plain;
          attrName = false;
          continue;
        }
        text(i);
        i = from = this.razor(i);
        attrName = afterEquals = false;
        continue;
      }
      switch (mode) {
        case Mode.Content: {
          if (raw) {
            if (
              c === "<" &&
              s[i + 1] === "/" &&
              s.slice(i + 2, i + 2 + raw.length).toLowerCase() === raw &&
              !isTagChar(s[i + 2 + raw.length])
            ) {
              tag = raw;
              closing = true;
              mode = Mode.Tag;
              i += 2 + raw.length;
              raw = "";
              continue;
            }
            i++;
            continue;
          }
          if (c === "<") {
            if (s.startsWith("<!--", i)) {
              mode = Mode.Comment;
              i += 4;
              continue;
            }
            const slash = s[i + 1] === "/";
            const nameAt = slash ? i + 2 : i + 1;
            if (isTagStart(s[nameAt])) {
              let end = nameAt;
              while (isTagChar(s[end])) end++;
              tag = s.slice(nameAt, end).toLowerCase();
              closing = slash;
              mode = Mode.Tag;
              attrName = afterEquals = false;
              i = end;
              continue;
            }
            if (s[i + 1] === "!" || s[i + 1] === "?") {
              mode = Mode.Declaration;
              i += 2;
              continue;
            }
          } else if (until === "section") {
            if (c === "{") braces++;
            else if (c === "}") {
              if (braces === 0) {
                text(i);
                this.closed = true;
                return i;
              }
              braces--;
            }
          } else if (until === "element" && c === "\n" && open.length) {
            const next = this.skipBlanks(i + 1);
            if (s[next] === "}" && this.indentOf(next) < indent) {
              text(i);
              this.closed = false;
              return i;
            }
          }
          i++;
          continue;
        }
        case Mode.Tag: {
          if (c === ">" || (c === "/" && s[i + 1] === ">")) {
            const selfClosing = c === "/";
            i += selfClosing ? 2 : 1;
            mode = Mode.Content;
            if (closing) {
              const at = open.lastIndexOf(tag);
              if (at >= 0) open.length = at;
            } else if (!selfClosing && !VOID.has(tag)) {
              open.push(tag);
              if (RAW.has(tag)) raw = tag;
            }
            if (until === "element" && !open.length) {
              text(i);
              this.closed = true;
              return i;
            }
            continue;
          }
          if (isSpace(c)) {
            if (!afterEquals) attrName = true;
            i++;
            continue;
          }
          if (afterEquals) {
            afterEquals = false;
            if (c === '"' || c === "'") {
              quote = c;
              mode = Mode.Value;
              i++;
            } else mode = Mode.Unquoted;
            continue;
          }
          attrName = false;
          if (c === "=") afterEquals = true;
          else if (c === '"' || c === "'") {
            quote = c;
            mode = Mode.Value;
          }
          i++;
          continue;
        }
        case Mode.Value:
          if (c === quote) mode = Mode.Tag;
          i++;
          continue;
        case Mode.Unquoted:
          if (c === ">" || isSpace(c)) {
            mode = Mode.Tag;
            continue;
          }
          i++;
          continue;
        case Mode.Comment:
          if (s.startsWith("-->", i)) {
            mode = Mode.Content;
            i += 3;
            continue;
          }
          i++;
          continue;
        case Mode.Declaration:
          if (c === ">") mode = Mode.Content;
          i++;
          continue;
      }
    }
    text(n);
    this.closed = false;
    return n;
  }
}

/** The Razor layer of `text`. */
export function scanRazor(text: string): RazorNode {
  return new Scanner(text).run();
}

export type RazorContext = "markup" | "code" | "comment";

/**
 * What a caret at `pos` of `text` types into: markup, C#, or a Razor comment. Right after a
 * block, section or element in code, it is what is around it; right after `@Model.Na`, still code.
 */
export function razorContextAt(text: string, pos: number): RazorContext {
  return contextIn(scanRazor(text), text, pos, "markup");
}

function contextIn(node: RazorNode, text: string, pos: number, context: RazorContext): RazorContext {
  // The child holding the character before the caret.
  const child = node.children.find((c) => c.from < pos && pos <= c.to);
  if (!child) return context;
  switch (child.name) {
    case "Text":
      return "markup";
    case "CSharp":
    case "DirectiveName":
    case "DirectiveValue":
      return "code";
    case "RazorComment":
      return pos === child.to && text.startsWith("*@", pos - 2) && pos - child.from >= 4 ? context : "comment";
    case "Markup":
      return pos === child.to && child.closed ? context : contextIn(child, text, pos, "markup");
    case "Expression":
      return contextIn(child, text, pos, "code");
    case "CodeBlock":
    case "Statement":
    case "Directive": {
      // Past a closed block the caret is back in what holds it; past `@model Foo`, still typing it.
      const last = child.children[child.children.length - 1];
      const closed = !!last && (last.name === "}" || last.name === "Block") && last.to === child.to;
      return pos === child.to && closed ? context : contextIn(child, text, pos, "code");
    }
    case "Block":
      return contextIn(child, text, pos, "code");
    default:
      return context;
  }
}
