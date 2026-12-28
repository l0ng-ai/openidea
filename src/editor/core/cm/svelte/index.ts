/**
 * Svelte components: HTML whose `{…}`, in text, tags and quoted attributes, are TypeScript or
 * Svelte's blocks (`{#if a}`). HTML reads the component with the expressions masked, and their own
 * trees, made from the real text, are mounted on the result.
 */
import { Language, LanguageSupport, foldService, indentService, type LRLanguage } from "@codemirror/language";
import { html, htmlLanguage } from "@codemirror/lang-html";
import {
  Parser,
  parseMixed,
  TreeFragment,
  type Input,
  type NestedParse,
  type PartialParse,
  type SyntaxNodeRef,
  type Tree,
} from "@lezer/common";
import { lessLanguage } from "@codemirror/lang-less";
import { componentTagNames } from "../customTags";
import { cssParser, HTML_SCRIPT_TYPES, HTML_STYLE_ATTRIBUTE } from "../htmlScripts";
import { sassParser } from "../sassParser";
import { blockFoldAt, blockIndent } from "./blocks";
import { svelteCloseBlock } from "./closeBlock";
import { expressionParser, genericsParser, tsParser } from "./expression";
import { maskExpressions, scanExpressions, type Expression } from "./scan";

const markup = html({
  selfClosingTags: true,
  nestedAttributes: HTML_STYLE_ATTRIBUTE,
  nestedLanguages: [
    {
      tag: "script",
      attrs: (a) => (a.lang ? a.lang === "ts" || a.lang === "typescript" : !a.type),
      parser: tsParser,
    },
    ...HTML_SCRIPT_TYPES,
    { tag: "style", attrs: (a) => a.lang === "postcss", parser: cssParser },
    { tag: "style", attrs: (a) => a.lang === "scss" || a.lang === "sass", parser: sassParser },
    { tag: "style", attrs: (a) => a.lang === "less", parser: lessLanguage.parser },
  ],
});
const htmlParser = (markup.language as LRLanguage).parser;

const HOSTS = new Set(["Text", "TextareaText", "OpenTag", "SelfClosingTag"]);

/** The value of `generics="T extends string"`, which declares the component's type parameters. */
function mountGenerics(node: SyntaxNodeRef, input: Input): NestedParse | null {
  const match = /\sgenerics\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(input.read(node.from, node.to));
  if (!match) return null;
  const to = node.from + match.index + match[0].length - 1;
  return { parser: genericsParser, overlay: [{ from: to - (match[1] ?? match[2])!.length, to }] };
}

/** The index of the first of `expressions` that ends after `pos`. */
function firstAfter(expressions: readonly Expression[], pos: number): number {
  let low = 0,
    high = expressions.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (expressions[mid]!.to <= pos) low = mid + 1;
    else high = mid;
  }
  return low;
}

function mountExpressions(expressions: readonly Expression[]) {
  return (node: SyntaxNodeRef, input: Input): NestedParse | null => {
    if (!HOSTS.has(node.name)) return null;
    if (/^<script\s/.test(input.read(node.from, Math.min(node.to, node.from + 8)))) {
      const generics = mountGenerics(node, input);
      if (generics) return generics;
    }
    const overlay: { from: number; to: number }[] = [];
    for (let i = firstAfter(expressions, node.from); i < expressions.length; i++) {
      const { from, to, place } = expressions[i]!;
      if (to > node.to) break;
      if (from >= node.from && place !== "component" && place !== "end") overlay.push({ from, to });
    }
    return overlay.length ? { parser: expressionParser, overlay } : null;
  };
}

/** The expressions that each finished tree was parsed with, at their places in the tree. */
const parsedWith = new WeakMap<Tree, readonly Expression[]>();

/**
 * The parts of `fragments` whose expressions are the same as before. An edit can open or close an
 * expression that reaches into unchanged text, which HTML then has to read again.
 */
function reusable(fragments: readonly TreeFragment[], expressions: readonly Expression[]): TreeFragment[] {
  const out: TreeFragment[] = [];
  for (const f of fragments) {
    const before = parsedWith.get(f.tree);
    if (!before) continue;
    let from = f.from;
    const keep = (to: number, openEnd: boolean) => {
      if (to > from) out.push(new TreeFragment(from, to, f.tree, f.offset, from > f.from || f.openStart, openEnd));
    };
    let a = firstAfter(before, f.from + f.offset),
      b = firstAfter(expressions, f.from);
    for (;;) {
      const old = before[a],
        now = expressions[b];
      const oldFrom = old ? old.from - f.offset : Infinity,
        nowFrom = now ? now.from : Infinity;
      if (Math.min(oldFrom, nowFrom) >= f.to) break;
      const same =
        oldFrom === nowFrom &&
        oldFrom >= f.from &&
        now!.to <= f.to &&
        old!.to - f.offset === now!.to &&
        old!.closed === now!.closed &&
        old!.place === now!.place;
      if (!same) {
        keep(Math.min(oldFrom, nowFrom), true);
        from = Math.max(from, oldFrom <= nowFrom ? old!.to - f.offset : now!.to);
      }
      if (oldFrom <= nowFrom) a++;
      if (nowFrom <= oldFrom) b++;
    }
    keep(f.to, f.openEnd);
  }
  return out;
}

/** The text from the first range to the last one, with what lies between them (a quote's `> `) blank. */
function readRanges(input: Input, ranges: readonly { from: number; to: number }[]): string {
  let text = "",
    pos = ranges[0]!.from;
  for (const { from, to } of ranges) {
    text += " ".repeat(from - pos) + input.read(from, to);
    pos = to;
  }
  return text;
}

class ComponentParser extends Parser {
  createParse(
    input: Input,
    fragments: readonly TreeFragment[],
    ranges: readonly { from: number; to: number }[],
  ): PartialParse {
    // Scans the whole component on each parse, which is linear in its length.
    const start = ranges[0]!.from,
      text = readRanges(input, ranges),
      inTree = scanExpressions(text),
      masked = maskExpressions(text, inTree),
      expressions = start ? inTree.map((e) => ({ ...e, from: e.from + start, to: e.to + start })) : inTree,
      reused = reusable(fragments, expressions);
    const maskedInput: Input = {
      length: input.length,
      lineChunks: false,
      chunk: (pos) => masked.slice(pos - start),
      read: (from, to) => masked.slice(from - start, to - start),
    };
    const parse = parseMixed(mountExpressions(expressions))(
      htmlParser.startParse(maskedInput, reused, ranges),
      input,
      reused,
      ranges,
    );
    return {
      get parsedPos() {
        return parse.parsedPos;
      },
      get stoppedAt() {
        return parse.stoppedAt;
      },
      stopAt: (pos) => parse.stopAt(pos),
      advance() {
        const tree = parse.advance();
        if (tree) parsedWith.set(tree, inTree);
        return tree;
      },
    };
  }
}

export const svelteLanguage = new Language(htmlLanguage.data, new ComponentParser(), [], "svelte");

export function svelte(): LanguageSupport {
  return new LanguageSupport(svelteLanguage, [
    markup.support,
    componentTagNames,
    foldService.of(blockFoldAt),
    indentService.of((cx, pos) => (svelteLanguage.isActiveAt(cx.state, pos) ? blockIndent(cx, pos) : undefined)),
    svelteLanguage.data.of({ indentOnInput: /^\s*\{\s*[:/][a-z][^}]*\}$/ }),
    svelteCloseBlock,
  ]);
}
