/**
 * Comments right above a declaration that aren't its own: the file's header, and the marks for tools that
 * hold for the code below. Deleting the declaration leaves them.
 */
import type { Text } from "@codemirror/state";

export interface CommentSyntax {
  line: string | null;
  block: [string, string] | null;
  language?: string;
}

/** Marks for tools, by the comment's text. The ones for the next line or declaration alone go with it. */
const MARKS = [
  // Linters, type checkers and coverage.
  /^(?:eslint|oxlint|stylelint)-(?:disable|enable)(?!-)\b/,
  /^(?:tslint|swiftlint|rubocop|phpcs|cspell):\s?(?:disable|enable)\b(?!-|:(?:next|this|previous)\b)/,
  /^(?:pylint:\s*(?:disable|enable|skip-file)(?!-)|(?:flake8|ruff):\s*(?:noqa|disable|enable))\b/,
  /^(?:mypy:\s*[\w-]+\s*(?:[,=]|$)|pyright:\s*(?:(?:basic|standard|strict)\s*(?:,|$)|\w+\s*=)|typed:\s*(?:ignore|false|true|strict|strong)$|@ts-(?:no)?check\b)/,
  /^(?:biome-ignore-(?:all|start|end)|deno-(?:lint|fmt)-ignore-file|ignore_for_file:|coverage:ignore-(?:file|start|end))/,
  /^(?:(?:istanbul|c8|v8) ignore (?:file|start|stop|end)|NOLINT(?:BEGIN|END)|ReSharper (?:disable(?! once)|restore))\b/,
  // Formatters.
  /^(?:prettier-ignore-(?:start|end)|fmt:\s*(?:on|off)|yapf:\s*(?:disable|enable)|isort:\s*(?:on|off|skip_file|split))\b/,
  /^(?:(?:@formatter:|CHECKSTYLE[.:]\s*)(?:on|off)\b|(?:clang-|dart )format (?:on|off)\s*(?:$|[^\w\s]))/i,
  // Declarations about the file.
  /^(?:swift-tools-version:|-\*-.*-\*-|vim?:\s*(?:set?\s|\w+=))/,
  /^(?:frozen_string_literal|warn_indent|shareable_constant_value):/,
];
/** Folding regions and notebook cells: what is above them belongs to other code. */
const BOUNDARY = /^(?:#?endregion\b|#region\b|<\/?editor-fold\b|%%(?!\S))/;
/** `// region Helpers`, or the prose `// region to free`: only the first has an end. */
const REGION = /^region\b/;
const REGION_EDGE = /^\W*(end)?region\b/;
/** Marks that hold for the whole file above its first statement, and only for the next one elsewhere. */
const TOP_MARKS = /^(?:(?:en)?coding[:=]\s*[-\w.]+$|shellcheck [\w-]+=|type:\s*ignore\b|\/\s*<reference\s)/;
/** ESLint and JSHint read these in block comments alone. */
const SCRIPT_MARKS = /^\/\*\s*(?:globals?|exported|eslint(?:-env)?|js[hl]int)\s/;
/** A license, a description of the file or a pragma, in a comment above the first statement. */
const FILE_HEADER = [
  /(?:^|[^"'`\w])(?:copyright\s*(?:\(c\)|©|\d{4})|(?:\(c\)|©)\s*\d{4}|SPDX-[\w-]+:|all rights reserved\b)/im,
  /(?:^|\. )\W*(?:copyright\b\s*(?::|by\b)|(?:this [\w ]+ is )?licensed under\b|do not edit\b)/im,
  /\bDO NOT EDIT\b/,
  /^\W*(?:this file (?:is|was) )?@generated\b(?! from\b)/im,
  /^\W*@(?:licen[sc]e|preserve|file|fileoverview|overview|packageDocumentation|flow|jsx\w*|(?:jest|vitest)-environment)\b/m,
];
/** Lines that open a file without being its first statement. */
const PREAMBLE = /^(?:#!.*|<\?php|(["'])use strict\1;?)$/;
/** `/// docs` and `//! docs`, unlike a `//////` rule. */
const DOC_LINE = /^\/\/[/!](?![/!])/;

/**
 * How the comment on lines `from..to` relates to the declaration below it: its own, a mark that stays when the
 * declaration goes, or the end of what may belong to the declaration.
 */
export function commentRole(
  doc: Text,
  from: number,
  to: number,
  syntax: CommentSyntax,
  /** No statement of the file is above it. */
  atTop: boolean,
): "own" | "mark" | "boundary" {
  const comment = doc.sliceString(doc.line(from).from, doc.line(to).to).trim();
  // `//!` and `/*!` document the file or block they are in.
  if (syntax.language === "rust" && /^\/[/*]!/.test(comment)) return "boundary";
  const body = bodyOf(comment, syntax);
  if (BOUNDARY.test(body)) return "boundary";
  if (REGION.test(body) && syntax.line && comment.startsWith(syntax.line)) {
    let open = 1;
    for (let n = to + 1; n <= doc.lines; n++) {
      const edge = REGION_EDGE.exec(doc.line(n).text);
      if (edge && (open += edge[1] ? -1 : 1) === 0) return "boundary";
    }
  }
  return MARKS.some((mark) => mark.test(body)) || (atTop && TOP_MARKS.test(body)) ? "mark" : "own";
}

function bodyOf(comment: string, { line, block }: CommentSyntax): string {
  if (block && comment.startsWith(block[0]))
    return comment
      .slice(block[0].length, -block[1].length)
      .replace(/^[\s*!]+/, "")
      .trimEnd();
  return comment.slice(line?.length ?? 0).replace(/^\s/, "");
}

/** The last line of the header above line `before` (0 without one), and whether no statement is above it. */
export function fileHeader(doc: Text, before: number, syntax: CommentSyntax): { end: number; atTop: boolean } {
  const { line, block } = syntax;
  const script = /^(?:java|type)script/.test(syntax.language ?? "");
  const text = (n: number) => doc.line(n).text.trim();
  const isHeader = (comment: string) => FILE_HEADER.some((header) => header.test(comment));
  let end = 0;
  for (let n = 1; n < before; n++) {
    const first = text(n);
    if (!first) continue;
    if (PREAMBLE.test(first) && (n === 1 || !first.startsWith("#!"))) {
      end = n;
      continue;
    }
    let last = n;
    if (block && first.startsWith(block[0])) {
      if (!first.includes(block[1], block[0].length)) while (++last < before && !text(last).includes(block[1]));
      if (last >= before || !text(last).endsWith(block[1])) return { end, atTop: false };
      const comment = doc.sliceString(doc.line(n).from, doc.line(last).to).trim();
      if (isHeader(comment) || (script && SCRIPT_MARKS.test(comment))) end = last;
    } else if (line && first.startsWith(line)) {
      const docs = DOC_LINE.test(first);
      while (last + 1 < before && text(last + 1).startsWith(line) && DOC_LINE.test(text(last + 1)) === docs) last++;
      if (isHeader(doc.sliceString(doc.line(n).from, doc.line(last).to))) end = last;
    } else return { end, atTop: false };
    n = last;
  }
  return { end, atTop: true };
}
