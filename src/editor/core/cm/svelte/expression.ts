/**
 * The code in `{…}` and in `generics="…"`. Each piece is parsed as TypeScript on its own, inside the
 * code that gives it meaning (`let item = 0` for the `item` of `{#each}`), which is then cut off.
 */
import { typescriptLanguage } from "@codemirror/lang-javascript";
import {
  NodeProp,
  NodeSet,
  NodeType,
  Parser,
  Tree,
  type Input,
  type PartialParse,
  type SyntaxNode,
  type TreeFragment,
} from "@lezer/common";
import { styleTags, tags as t } from "@lezer/highlight";
import { JS_TAGS } from "../jsTags";
import { CLOSING_BLOCK, eachOuterChar, lastOuterWord, matchAt } from "./scan";

export const tsParser = typescriptLanguage.parser.configure({ props: [styleTags(JS_TAGS)] });

const nodes = new NodeSet([
  NodeType.define({ id: 0, name: "SvelteCode" }),
  NodeType.define({ id: 1, name: "SvelteExpression" }),
  NodeType.define({ id: 2, name: "{", props: [[NodeProp.closedBy, ["}"]]] }),
  NodeType.define({ id: 3, name: "}", props: [[NodeProp.openedBy, ["{"]]] }),
  NodeType.define({ id: 4, name: "BlockKeyword" }),
]).extend(styleTags({ "{ }": t.brace, BlockKeyword: t.keyword }));
const [CODE, EXPRESSION, OPEN, CLOSE, KEYWORD] = nodes.types as [NodeType, NodeType, NodeType, NodeType, NodeType];

/** `node` without what is outside `from..to`. */
function cut(node: SyntaxNode, from: number, to: number): Tree {
  if (node.from >= from && node.to <= to) return node.toTree();
  const start = Math.max(node.from, from),
    children: Tree[] = [],
    positions: number[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.to <= from || child.from >= to) continue;
    children.push(cut(child, from, to));
    positions.push(Math.max(child.from, from) - start);
  }
  return new Tree(node.type, children, positions, Math.min(node.to, to) - start);
}

function parseWithin(before: string, code: string, after: string): Tree {
  const tree = tsParser.parse(before + code + after);
  return cut(tree.topNode, before.length, before.length + code.length);
}

type Context = readonly [before: string, after: string];
// The line breaks end a `//` comment in the code.
const VALUE: Context = ["(", "\n)"],
  SPREAD: Context = ["[", "\n]"],
  PATTERN: Context = ["let ", "\n= 0"],
  CONST: Context = ["const ", ""],
  DECLARATION: Context = ["", "\n"],
  SIGNATURE: Context = ["function ", "\n{}"],
  TYPE_PARAMETERS: Context = ["type T<", "\n> = 0"];

/** Before a `(` in `{#each}`, makes it a part of the item's type (`as x: (A | B)[]`), not the key. */
const TYPE_FOLLOWS = /(?:[:|&?]|=>|\bkeyof)\s*$/;

function parseExpression(text: string): Tree {
  // Pieces without a brace: a comment between attributes, and a directive's `in:`.
  if (text[0] === "/") return parseWithin("", text, "\n");
  if (text[0] !== "{") return new Tree(KEYWORD, [], [], text.length);
  const children: Tree[] = [],
    positions: number[] = [];
  const add = (tree: Tree, at: number) => {
    children.push(tree);
    positions.push(at);
  };
  const mark = (type: NodeType, from: number, to: number) => add(new Tree(type, [], [], to - from), from);
  const code = (context: Context, from: number, to: number) => {
    if (text.slice(from, to).trim()) add(parseWithin(context[0], text.slice(from, to), context[1]), from);
  };
  /** `value word pattern`, where `word` and the pattern may be missing. */
  const binding = (word: string, from: number, to: number): number => {
    const at = lastOuterWord(text, word, from, to);
    code(VALUE, from, at < 0 ? to : at);
    if (at < 0) return -1;
    mark(KEYWORD, at, at + word.length);
    return at + word.length;
  };

  const end = text.endsWith("}") && text.length > 1 ? text.length - 1 : text.length;
  mark(OPEN, 0, 1);
  const closing = matchAt(CLOSING_BLOCK, text, 0)?.[0].slice(1),
    marker = closing ?? /^\{(\s*[#:@][a-z]*)/.exec(text)?.[1],
    block = marker?.trim();
  let from = 1 + (marker?.length ?? 0);
  if (block) mark(KEYWORD, from - block.length, from);

  if (block === "#each") {
    const item = lastOuterWord(text, "as", from, end) < 0 ? -1 : binding("as", from, end);
    let start = item < 0 ? from : item,
      context = item < 0 ? VALUE : PATTERN;
    const parts: [Context, number, number][] = [];
    let angles = 0;
    eachOuterChar(text, start, end, (i) => {
      // After `as`, `<` is only in the item's type: `as x: Map<A, B>, i`.
      if (item >= 0 && text[i] === "<") angles++;
      else if (item >= 0 && text[i] === ">" && text[i - 1] !== "=") angles--;
      else if (angles > 0) return;
      else if (text[i] === ",") {
        parts.push([context, start, i]);
        start = i + 1;
        context = PATTERN;
      } else if (text[i] === "(" && item >= 0 && !TYPE_FOLLOWS.test(text.slice(start, i))) {
        parts.push([context, start, i]);
        start = i;
        context = VALUE;
        return true;
      }
    });
    for (const part of [...parts, [context, start, end] as const]) code(...part);
  } else if (block === "#await") {
    const word = lastOuterWord(text, "then", from, end) < 0 ? "catch" : "then";
    const result = binding(word, from, end);
    if (result >= 0) code(PATTERN, result, end);
  } else if (block === ":then" || block === ":catch") {
    code(PATTERN, from, end);
  } else if (block === "#snippet") {
    code(SIGNATURE, from, end);
  } else if (block === "@const") {
    code(CONST, from, end);
  } else if (!block && /^\s*(?:let|const)\b/.test(text.slice(from, end))) {
    code(DECLARATION, from, end);
  } else {
    const elseIf = block === ":else" && /^\s+if\b/.exec(text.slice(from, end));
    if (elseIf) {
      from += elseIf[0].length;
      mark(KEYWORD, from - 2, from);
    }
    code(/^\s*\.\.\./.test(text.slice(from, end)) ? SPREAD : VALUE, from, end);
  }
  if (end < text.length) mark(CLOSE, end, text.length);
  return new Tree(EXPRESSION, children, positions, text.length);
}

const CACHE_SIZE = 2000;

/** Parses each range with `parse`. Trees hold no absolute positions, so equal code shares one. */
class PieceParser extends Parser {
  private readonly cache = new Map<string, Tree>();

  constructor(private readonly parsePiece: (text: string) => Tree) {
    super();
  }

  private piece(text: string): Tree {
    let tree = this.cache.get(text);
    if (!tree) {
      if (this.cache.size >= CACHE_SIZE) this.cache.clear();
      this.cache.set(text, (tree = this.parsePiece(text)));
    }
    return tree;
  }

  createParse(
    input: Input,
    _fragments: readonly TreeFragment[],
    ranges: readonly { from: number; to: number }[],
  ): PartialParse {
    const start = ranges[0]!.from,
      children: Tree[] = [],
      positions: number[] = [];
    let pos = start,
      next = 0,
      stoppedAt: number | null = null;
    return {
      get parsedPos() {
        return pos;
      },
      get stoppedAt() {
        return stoppedAt;
      },
      stopAt(at) {
        stoppedAt = at;
      },
      advance: () => {
        const range = ranges[next++];
        if (!range || (stoppedAt !== null && range.from >= stoppedAt))
          return new Tree(CODE, children, positions, pos - start);
        children.push(this.piece(input.read(range.from, range.to)));
        positions.push(range.from - start);
        pos = range.to;
        return null;
      },
    };
  }
}

export const expressionParser = new PieceParser(parseExpression);
export const genericsParser = new PieceParser((text) => parseWithin(TYPE_PARAMETERS[0], text, TYPE_PARAMETERS[1]));
