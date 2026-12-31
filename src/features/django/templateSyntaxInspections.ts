/**
 * Django template structure inspections: block tags whose opening and closing tags do not
 * match, one-line `{# … #}` comments with a missing `{#` or `#}`, duplicated `{% block %}`
 * names, `{% endblock %}` / `{% endpartialdef %}` names that differ from their block,
 * `{% extends %}` tags that are not the first tag of the template, and comparison operators
 * without whitespace before or after.
 * Comments and the raw content of `{% comment %}` / `{% verbatim %}` are skipped, and
 * unknown custom tags are left alone.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";
import { BLOCK_TAGS } from "@/editor/core/cm/django/tokens";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  DJANGO_BROKEN_LINE_COMMENT_INSPECTION,
  DJANGO_BROKEN_LINE_COMMENT_PRODUCER,
  DJANGO_CLOSE_TAG_INSPECTION,
  DJANGO_CLOSE_TAG_PRODUCER,
  DJANGO_COMPARISON_WHITESPACE_INSPECTION,
  DJANGO_COMPARISON_WHITESPACE_PRODUCER,
  DJANGO_DUPLICATED_BLOCK_NAMES_INSPECTION,
  DJANGO_DUPLICATED_BLOCK_NAMES_PRODUCER,
  DJANGO_END_BLOCK_NAMES_INSPECTION,
  DJANGO_END_BLOCK_NAMES_PRODUCER,
  DJANGO_EXTENDS_TAG_POSITION_INSPECTION,
  DJANGO_EXTENDS_TAG_POSITION_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { templateText, templateTree } from "./templateSnapshot";

/** Larger templates are not parsed after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;
const TAG_HEAD = /^\s*([A-Za-z_][A-Za-z0-9_]*)/;
/** First whitespace-separated argument after a tag name. */
const TAG_ARGUMENT = /^\s*(\S+)/;
/** A plain block name: letters, digits or underscores only. */
const BLOCK_NAME = /^[A-Za-z0-9_]+$/;
const WHITESPACE = /\s/;

/** End tag name (`endif`) → opening tag name (`if`). */
const OPEN_BY_END: ReadonlyMap<string, string> = new Map(
  [...BLOCK_TAGS.keys()].map((name) => [`end${name}`, name] as const),
);
/** Middle tags (`else`, `elif`, `empty`, `plural`). */
const MIDDLE_TAGS: ReadonlySet<string> = new Set([...BLOCK_TAGS.values()].flat());

export interface CloseTagProblem {
  kind: "unclosed" | "stray" | "middle";
  /** Tag name: the opening tag, the closing tag or the middle tag. */
  name: string;
  /** Offsets of the whole `{% … %}` tag. */
  from: number;
  to: number;
}

export interface BrokenCommentProblem {
  kind: "unclosed" | "stray";
  /** Offsets of the `{#` or `#}` token. */
  from: number;
  to: number;
}

export interface DuplicatedBlockProblem {
  /** The block name an earlier `{% block %}` tag already used. */
  name: string;
  /** Offsets of the whole `{% block name %}` tag. */
  from: number;
  to: number;
}

export interface EndBlockNameProblem {
  kind: "block" | "partialdef";
  /** Closing tag name: `endblock` or `endpartialdef`. */
  name: string;
  /** Offsets of the whole closing tag. */
  from: number;
  to: number;
}

export interface ExtendsPositionProblem {
  /** Offsets of the whole `{% extends … %}` tag. */
  from: number;
  to: number;
}

export interface ComparisonWhitespaceProblem {
  kind: "before" | "after" | "both";
  /** Offsets of the comparison operator. */
  from: number;
  to: number;
}

export interface TemplateSyntaxProblems {
  closeTags: CloseTagProblem[];
  comments: BrokenCommentProblem[];
  duplicatedBlocks: DuplicatedBlockProblem[];
  endBlockNames: EndBlockNameProblem[];
  extendsPosition: ExtendsPositionProblem[];
  comparisonWhitespace: ComparisonWhitespaceProblem[];
}

interface TagToken {
  kind: "tag";
  name: string;
  /** First whitespace-separated argument after the tag name, if any. */
  arg: string | null;
  from: number;
  to: number;
}

interface UnclosedCommentToken {
  kind: "unclosed-comment";
  from: number;
  to: number;
}

interface StrayCommentEndToken {
  kind: "stray-comment-end";
  from: number;
  to: number;
}

type TemplateToken = TagToken | UnclosedCommentToken | StrayCommentEndToken;

interface OpenTag {
  name: string;
  /** First argument of the opening tag (the block or partialdef name, for example). */
  arg: string | null;
  /** A project's own block tag: known only by its end tag, so never reported itself. */
  custom?: boolean;
  from: number;
  to: number;
}

/** Offset just after `close` from `from`, skipping quoted strings; -1 when absent. */
function skipToClose(text: string, from: number, close: string): number {
  let i = from;
  let quote: string | null = null;
  while (i < text.length) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === quote || c === "\n") quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      i++;
      continue;
    }
    if (c === close[0] && text[i + 1] === close[1]) return i + 2;
    i++;
  }
  return -1;
}

/** The `{% … %}` tag starting at `start`, with whitespace control `{%-` / `-%}` and quoted strings respected. */
function readTag(text: string, start: number): TagToken | null {
  if (!text.startsWith("{%", start)) return null;
  let contentFrom = start + 2;
  if (text[contentFrom] === "-") contentFrom++;
  const end = skipToClose(text, contentFrom, "%}");
  if (end < 0) return null;
  let contentEnd = end - 2;
  if (text[contentEnd - 1] === "-") contentEnd--;
  const content = text.slice(contentFrom, contentEnd);
  const head = TAG_HEAD.exec(content);
  const name = head?.[1] ?? "";
  const arg = head ? (TAG_ARGUMENT.exec(content.slice(head[0].length))?.[1] ?? null) : null;
  return { kind: "tag", name, arg, from: start, to: end };
}

/** The `{% end<name> %}` closing the raw block whose open tag ends at `from`, if any. */
function findRawEnd(text: string, from: number, endName: string): TagToken | null {
  let i = from;
  while (i < text.length) {
    const next = text.indexOf("{%", i);
    if (next < 0) return null;
    const tag = readTag(text, next);
    if (!tag) {
      i = next + 2;
      continue;
    }
    if (tag.name === endName) return tag;
    i = tag.to;
  }
  return null;
}

function scanTemplate(text: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "{" && text[i + 1] === "#") {
      const lineEnd = text.indexOf("\n", i + 2);
      const close = text.indexOf("#}", i + 2);
      if (close >= 0 && (lineEnd < 0 || close < lineEnd)) {
        i = close + 2;
      } else {
        tokens.push({ kind: "unclosed-comment", from: i, to: i + 2 });
        i += 2;
      }
      continue;
    }
    if (c === "{" && text[i + 1] === "%") {
      const tag = readTag(text, i);
      if (!tag) {
        i += 2;
        continue;
      }
      tokens.push(tag);
      if (tag.name === "comment" || tag.name === "verbatim") {
        const end = findRawEnd(text, tag.to, `end${tag.name}`);
        if (end) {
          tokens.push(end);
          i = end.to;
        } else {
          i = text.length;
        }
      } else {
        i = tag.to;
      }
      continue;
    }
    if (c === "{" && text[i + 1] === "{") {
      const end = skipToClose(text, i + 2, "}}");
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === "#" && text[i + 1] === "}") {
      tokens.push({ kind: "stray-comment-end", from: i, to: i + 2 });
      i += 2;
      continue;
    }
    i++;
  }
  return tokens;
}

function closeMiddleTag(name: string, from: number, to: number, stack: OpenTag[], problems: CloseTagProblem[]): void {
  let index = stack.length - 1;
  // A project's own block tag may take any middle tag (`{% flag %}…{% else %}…{% endflag %}`).
  if (stack[index]?.custom) return;
  while (index >= 0 && !stack[index]!.custom && !BLOCK_TAGS.get(stack[index]!.name)?.includes(name)) index--;
  if (index < 0) {
    if (stack.some((open) => open.custom)) return;
    problems.push({ kind: "middle", name, from, to });
    return;
  }
  for (const open of stack.splice(index + 1)) {
    if (!open.custom) problems.push({ kind: "unclosed", name: open.name, from: open.from, to: open.to });
  }
}

function closeEndTag(
  openName: string,
  name: string,
  from: number,
  to: number,
  stack: OpenTag[],
  problems: CloseTagProblem[],
): OpenTag | null {
  if (!stack.length) {
    problems.push({ kind: "stray", name, from, to });
    return null;
  }
  while (stack.length) {
    const open = stack[stack.length - 1]!;
    stack.pop();
    if (open.name === openName) return open;
    if (open.custom) continue;
    // A mismatched closing tag leaves this opening tag unclosed and may close an outer one.
    problems.push({ kind: "unclosed", name: open.name, from: open.from, to: open.to });
  }
  return null;
}

function closeTagProblemsFrom(tokens: readonly TemplateToken[]): CloseTagProblem[] {
  const stack: OpenTag[] = [];
  const problems: CloseTagProblem[] = [];
  const names = new Set(tokens.map((token) => (token.kind === "tag" ? token.name : "")));
  for (const token of tokens) {
    if (token.kind !== "tag" || !token.name) continue;
    const { name, arg, from, to } = token;
    if (MIDDLE_TAGS.has(name)) {
      closeMiddleTag(name, from, to, stack, problems);
      continue;
    }
    const openName = OPEN_BY_END.get(name);
    if (openName) {
      closeEndTag(openName, name, from, to, stack, problems);
      continue;
    }
    if (BLOCK_TAGS.has(name)) stack.push({ name, arg, from, to });
    else if (names.has(`end${name}`)) stack.push({ name, arg, from, to, custom: true });
    else if (name.startsWith("end")) {
      const index = stack.findLastIndex((open) => open.custom && open.name === name.slice(3));
      if (index >= 0) stack.splice(index, 1);
    }
  }
  for (const open of stack.filter((tag) => !tag.custom))
    problems.push({ kind: "unclosed", name: open.name, from: open.from, to: open.to });
  return problems.sort((a, b) => a.from - b.from);
}

/** The plain block name a tag's first argument names, if it is one. */
function plainName(tag: { arg: string | null }): string | null {
  return tag.arg && BLOCK_NAME.test(tag.arg) ? tag.arg : null;
}

function duplicatedBlockProblemsFrom(tokens: readonly TemplateToken[]): DuplicatedBlockProblem[] {
  const seen = new Set<string>();
  const problems: DuplicatedBlockProblem[] = [];
  for (const token of tokens) {
    if (token.kind !== "tag" || token.name !== "block") continue;
    const name = plainName(token);
    if (!name) continue;
    if (seen.has(name)) problems.push({ name, from: token.from, to: token.to });
    else seen.add(name);
  }
  return problems;
}

const END_BLOCK_KINDS: ReadonlyMap<string, EndBlockNameProblem["kind"]> = new Map([
  ["endblock", "block"] as const,
  ["endpartialdef", "partialdef"] as const,
]);

function endBlockNameProblemsFrom(tokens: readonly TemplateToken[]): EndBlockNameProblem[] {
  const stack: OpenTag[] = [];
  const problems: EndBlockNameProblem[] = [];
  const names = new Set(tokens.map((token) => (token.kind === "tag" ? token.name : "")));
  for (const token of tokens) {
    if (token.kind !== "tag" || !token.name) continue;
    const { name, arg, from, to } = token;
    if (MIDDLE_TAGS.has(name)) {
      // Keep the stack in step with the close-tag check without reporting its problems twice.
      closeMiddleTag(name, from, to, stack, []);
      continue;
    }
    const openName = OPEN_BY_END.get(name);
    if (openName) {
      const open = closeEndTag(openName, name, from, to, stack, []);
      const kind = END_BLOCK_KINDS.get(name);
      if (!kind || !open) continue;
      const openArg = plainName(open);
      const closeArg = plainName(token);
      if (openArg && closeArg && openArg !== closeArg) problems.push({ kind, name, from, to });
      continue;
    }
    if (BLOCK_TAGS.has(name)) stack.push({ name, arg, from, to });
    else if (names.has(`end${name}`)) stack.push({ name, arg, from, to, custom: true });
    else if (name.startsWith("end")) {
      const index = stack.findLastIndex((open) => open.custom && open.name === name.slice(3));
      if (index >= 0) stack.splice(index, 1);
    }
  }
  return problems.sort((a, b) => a.from - b.from);
}

function extendsPositionProblemsFrom(tokens: readonly TemplateToken[]): ExtendsPositionProblem[] {
  let firstTagSeen = false;
  const problems: ExtendsPositionProblem[] = [];
  for (const token of tokens) {
    if (token.kind !== "tag" || !token.name) continue;
    if (!firstTagSeen) {
      firstTagSeen = true;
      if (token.name === "extends") continue;
    }
    if (token.name === "extends") problems.push({ from: token.from, to: token.to });
  }
  return problems;
}

function commentProblemsFrom(tokens: readonly TemplateToken[]): BrokenCommentProblem[] {
  const problems: BrokenCommentProblem[] = [];
  for (const token of tokens) {
    if (token.kind === "unclosed-comment") problems.push({ kind: "unclosed", from: token.from, to: token.to });
    else if (token.kind === "stray-comment-end") problems.push({ kind: "stray", from: token.from, to: token.to });
  }
  return problems;
}

function comparisonWhitespaceProblemsFrom(
  text: string,
  tokens: readonly TemplateToken[],
  tree: Tree = djangoTemplateParser.parse(text),
): ComparisonWhitespaceProblem[] {
  const tags = tokens.filter((token): token is TagToken => token.kind === "tag" && token.name !== "");
  if (!tags.length) return [];
  const problems: ComparisonWhitespaceProblem[] = [];
  // The parser still reports operators of an unclosed tag; only operators inside a complete tag count.
  let tagIndex = 0;
  const visit = (node: SyntaxNode) => {
    if (node.name === "CompareOp") {
      while (tagIndex < tags.length && tags[tagIndex]!.to <= node.from) tagIndex++;
      const tag = tags[tagIndex];
      if (tag && tag.from <= node.from && node.to <= tag.to) {
        const before = node.from > tag.from && !WHITESPACE.test(text[node.from - 1]!);
        const after = node.to < tag.to && !WHITESPACE.test(text[node.to]!);
        if (before || after) {
          const kind = before && after ? "both" : before ? "before" : "after";
          problems.push({ kind, from: node.from, to: node.to });
        }
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  };
  visit(tree.topNode);
  return problems.sort((a, b) => a.from - b.from);
}

/** All structure checks of a Django template, in source order. */
export function analyzeTemplateSyntax(text: string, tree?: Tree): TemplateSyntaxProblems {
  const tokens = scanTemplate(text);
  return {
    closeTags: closeTagProblemsFrom(tokens),
    comments: commentProblemsFrom(tokens),
    duplicatedBlocks: duplicatedBlockProblemsFrom(tokens),
    endBlockNames: endBlockNameProblemsFrom(tokens),
    extendsPosition: extendsPositionProblemsFrom(tokens),
    comparisonWhitespace: comparisonWhitespaceProblemsFrom(text, tokens, tree),
  };
}

/** Block tags in `text` that are unclosed, stray, mismatched or out of place. */
export function closeTagProblems(text: string): CloseTagProblem[] {
  return closeTagProblemsFrom(scanTemplate(text));
}

/** One-line comments in `text` with a `{#` or `#}` that has no pair. */
export function brokenLineCommentProblems(text: string): BrokenCommentProblem[] {
  return commentProblemsFrom(scanTemplate(text));
}

/** `{% block name %}` tags in `text` whose name an earlier block already used. */
export function duplicatedBlockProblems(text: string): DuplicatedBlockProblem[] {
  return duplicatedBlockProblemsFrom(scanTemplate(text));
}

/** `{% endblock name %}` and `{% endpartialdef name %}` tags in `text` whose name differs from their opening tag. */
export function endBlockNameProblems(text: string): EndBlockNameProblem[] {
  return endBlockNameProblemsFrom(scanTemplate(text));
}

/** `{% extends %}` tags in `text` that are not the first tag of the template. */
export function extendsPositionProblems(text: string): ExtendsPositionProblem[] {
  return extendsPositionProblemsFrom(scanTemplate(text));
}

/** Comparison operators in `{% … %}` tags of `text` without whitespace before and/or after. */
export function comparisonWhitespaceProblems(text: string, tree?: Tree): ComparisonWhitespaceProblem[] {
  return comparisonWhitespaceProblemsFrom(text, scanTemplate(text), tree);
}

function closeTagMessage(problem: CloseTagProblem): string {
  if (problem.kind === "unclosed") return tx`No closing tag for '${problem.name}' opening tag`;
  if (problem.kind === "stray") return tx`Closing tag without an opening tag`;
  return tx`No opening tag for '${problem.name}'`;
}

function commentMessage(problem: BrokenCommentProblem): string {
  return problem.kind === "unclosed" ? tx`Start comment {# without ending #}` : tx`End comment #} without starting {#`;
}

function duplicatedBlockMessage(problem: DuplicatedBlockProblem): string {
  return tx`Block name '${problem.name}' is duplicated`;
}

function endBlockNameMessage(problem: EndBlockNameProblem): string {
  return problem.kind === "block" ? tx("End block name doesn't match") : tx("End partialdef name doesn't match");
}

function comparisonWhitespaceMessage(problem: ComparisonWhitespaceProblem): string {
  if (problem.kind === "both") return tx("Whitespace expected before and after comparison operator");
  if (problem.kind === "before") return tx("Whitespace expected before comparison operator");
  return tx("Whitespace expected after comparison operator");
}

export function templateSyntaxInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const releases = [
      DJANGO_CLOSE_TAG_PRODUCER,
      DJANGO_BROKEN_LINE_COMMENT_PRODUCER,
      DJANGO_DUPLICATED_BLOCK_NAMES_PRODUCER,
      DJANGO_END_BLOCK_NAMES_PRODUCER,
      DJANGO_EXTENDS_TAG_POSITION_PRODUCER,
      DJANGO_COMPARISON_WHITESPACE_PRODUCER,
    ].map((producer) => holdFileDiagnostics(path, producer));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let generation = 0;
    let offProfile = () => {};

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(check, delay);
    };

    const publish = (doc: Text, found: TemplateSyntaxProblems) => {
      setFileDiagnostics(
        path,
        DJANGO_CLOSE_TAG_PRODUCER,
        found.closeTags.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: closeTagMessage(problem),
          source: "Django",
          code: null,
        })),
      );
      setFileDiagnostics(
        path,
        DJANGO_BROKEN_LINE_COMMENT_PRODUCER,
        found.comments.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: commentMessage(problem),
          source: "Django",
          code: null,
        })),
      );
      setFileDiagnostics(
        path,
        DJANGO_DUPLICATED_BLOCK_NAMES_PRODUCER,
        found.duplicatedBlocks.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: duplicatedBlockMessage(problem),
          source: "Django",
          code: null,
        })),
      );
      setFileDiagnostics(
        path,
        DJANGO_END_BLOCK_NAMES_PRODUCER,
        found.endBlockNames.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: endBlockNameMessage(problem),
          source: "Django",
          code: null,
        })),
      );
      setFileDiagnostics(
        path,
        DJANGO_EXTENDS_TAG_POSITION_PRODUCER,
        found.extendsPosition.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: tx("Extends tag must be first tag in template"),
          source: "Django",
          code: null,
        })),
      );
      setFileDiagnostics(
        path,
        DJANGO_COMPARISON_WHITESPACE_PRODUCER,
        found.comparisonWhitespace.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: comparisonWhitespaceMessage(problem),
          source: "Django",
          code: null,
        })),
      );
    };

    const check = () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      const closeTag = profile[DJANGO_CLOSE_TAG_INSPECTION]?.enabled !== false;
      const brokenComment = profile[DJANGO_BROKEN_LINE_COMMENT_INSPECTION]?.enabled !== false;
      const duplicatedBlocks = profile[DJANGO_DUPLICATED_BLOCK_NAMES_INSPECTION]?.enabled !== false;
      const endBlockNames = profile[DJANGO_END_BLOCK_NAMES_INSPECTION]?.enabled !== false;
      const extendsPosition = profile[DJANGO_EXTENDS_TAG_POSITION_INSPECTION]?.enabled !== false;
      const comparisonWhitespace = profile[DJANGO_COMPARISON_WHITESPACE_INSPECTION]?.enabled !== false;
      let found: TemplateSyntaxProblems = {
        closeTags: [],
        comments: [],
        duplicatedBlocks: [],
        endBlockNames: [],
        extendsPosition: [],
        comparisonWhitespace: [],
      };
      if (
        (closeTag || brokenComment || duplicatedBlocks || endBlockNames || extendsPosition || comparisonWhitespace) &&
        doc.length <= MAX_LENGTH
      ) {
        const all = analyzeTemplateSyntax(templateText(doc), templateTree(doc));
        found = {
          closeTags: closeTag ? all.closeTags : [],
          comments: brokenComment ? all.comments : [],
          duplicatedBlocks: duplicatedBlocks ? all.duplicatedBlocks : [],
          endBlockNames: endBlockNames ? all.endBlockNames : [],
          extendsPosition: extendsPosition ? all.extendsPosition : [],
          comparisonWhitespace: comparisonWhitespace ? all.comparisonWhitespace : [],
        };
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      value.found = found;
      publish(doc, found);
    };

    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: {
        closeTags: [],
        comments: [],
        duplicatedBlocks: [],
        endBlockNames: [],
        extendsPosition: [],
        comparisonWhitespace: [],
      } as TemplateSyntaxProblems,
      update: (u: { docChanged: boolean }) => {
        if (!u.docChanged) return;
        value.found = {
          closeTags: [],
          comments: [],
          duplicatedBlocks: [],
          endBlockNames: [],
          extendsPosition: [],
          comparisonWhitespace: [],
        };
        schedule(DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offProfile();
        for (const release of releases) release();
      },
    };

    offProfile = subscribeInspectionProfile(() => schedule(0));
    check();
    return value;
  });

  return [plugin];
}
