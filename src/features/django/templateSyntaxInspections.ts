/**
 * Django template structure inspections: block tags whose opening and closing tags do not
 * match, and one-line `{# … #}` comments with a missing `{#` or `#}`. Comments and the raw
 * content of `{% comment %}` / `{% verbatim %}` are skipped, and unknown custom tags are
 * left alone.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { BLOCK_TAGS } from "@/editor/core/cm/django/tokens";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  DJANGO_BROKEN_LINE_COMMENT_INSPECTION,
  DJANGO_BROKEN_LINE_COMMENT_PRODUCER,
  DJANGO_CLOSE_TAG_INSPECTION,
  DJANGO_CLOSE_TAG_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";

/** Larger templates are not parsed after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;
const TAG_HEAD = /^\s*([A-Za-z_][A-Za-z0-9_]*)/;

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

export interface TemplateSyntaxProblems {
  closeTags: CloseTagProblem[];
  comments: BrokenCommentProblem[];
}

interface TagToken {
  kind: "tag";
  name: string;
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
  const name = TAG_HEAD.exec(text.slice(contentFrom, end - 2))?.[1] ?? "";
  return { kind: "tag", name, from: start, to: end };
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
): void {
  if (!stack.length) {
    problems.push({ kind: "stray", name, from, to });
    return;
  }
  while (stack.length) {
    const open = stack[stack.length - 1]!;
    stack.pop();
    if (open.name === openName) return;
    if (open.custom) continue;
    // A mismatched closing tag leaves this opening tag unclosed and may close an outer one.
    problems.push({ kind: "unclosed", name: open.name, from: open.from, to: open.to });
  }
}

function closeTagProblemsFrom(tokens: readonly TemplateToken[]): CloseTagProblem[] {
  const stack: OpenTag[] = [];
  const problems: CloseTagProblem[] = [];
  const names = new Set(tokens.map((token) => (token.kind === "tag" ? token.name : "")));
  for (const token of tokens) {
    if (token.kind !== "tag" || !token.name) continue;
    const { name, from, to } = token;
    if (MIDDLE_TAGS.has(name)) {
      closeMiddleTag(name, from, to, stack, problems);
      continue;
    }
    const openName = OPEN_BY_END.get(name);
    if (openName) {
      closeEndTag(openName, name, from, to, stack, problems);
      continue;
    }
    if (BLOCK_TAGS.has(name)) stack.push({ name, from, to });
    else if (names.has(`end${name}`)) stack.push({ name, from, to, custom: true });
    else if (name.startsWith("end")) {
      const index = stack.findLastIndex((open) => open.custom && open.name === name.slice(3));
      if (index >= 0) stack.splice(index, 1);
    }
  }
  for (const open of stack.filter((tag) => !tag.custom))
    problems.push({ kind: "unclosed", name: open.name, from: open.from, to: open.to });
  return problems.sort((a, b) => a.from - b.from);
}

function commentProblemsFrom(tokens: readonly TemplateToken[]): BrokenCommentProblem[] {
  const problems: BrokenCommentProblem[] = [];
  for (const token of tokens) {
    if (token.kind === "unclosed-comment") problems.push({ kind: "unclosed", from: token.from, to: token.to });
    else if (token.kind === "stray-comment-end") problems.push({ kind: "stray", from: token.from, to: token.to });
  }
  return problems;
}

/** Both structure checks of a Django template, in source order. */
export function analyzeTemplateSyntax(text: string): TemplateSyntaxProblems {
  const tokens = scanTemplate(text);
  return { closeTags: closeTagProblemsFrom(tokens), comments: commentProblemsFrom(tokens) };
}

/** Block tags in `text` that are unclosed, stray, mismatched or out of place. */
export function closeTagProblems(text: string): CloseTagProblem[] {
  return closeTagProblemsFrom(scanTemplate(text));
}

/** One-line comments in `text` with a `{#` or `#}` that has no pair. */
export function brokenLineCommentProblems(text: string): BrokenCommentProblem[] {
  return commentProblemsFrom(scanTemplate(text));
}

function closeTagMessage(problem: CloseTagProblem): string {
  if (problem.kind === "unclosed") return tx`No closing tag for '${problem.name}' opening tag`;
  if (problem.kind === "stray") return tx`Closing tag without an opening tag`;
  return tx`No opening tag for '${problem.name}'`;
}

function commentMessage(problem: BrokenCommentProblem): string {
  return problem.kind === "unclosed" ? tx`Start comment {# without ending #}` : tx`End comment #} without starting {#`;
}

export function templateSyntaxInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const releases = [DJANGO_CLOSE_TAG_PRODUCER, DJANGO_BROKEN_LINE_COMMENT_PRODUCER].map((producer) =>
      holdFileDiagnostics(path, producer),
    );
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
    };

    const check = () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      const closeTag = profile[DJANGO_CLOSE_TAG_INSPECTION]?.enabled !== false;
      const brokenComment = profile[DJANGO_BROKEN_LINE_COMMENT_INSPECTION]?.enabled !== false;
      let found: TemplateSyntaxProblems = { closeTags: [], comments: [] };
      if ((closeTag || brokenComment) && doc.length <= MAX_LENGTH) {
        const all = analyzeTemplateSyntax(doc.toString());
        found = {
          closeTags: closeTag ? all.closeTags : [],
          comments: brokenComment ? all.comments : [],
        };
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      value.found = found;
      publish(doc, found);
    };

    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: { closeTags: [], comments: [] } as TemplateSyntaxProblems,
      update: (u: { docChanged: boolean }) => {
        if (!u.docChanged) return;
        value.found = { closeTags: [], comments: [] };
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
