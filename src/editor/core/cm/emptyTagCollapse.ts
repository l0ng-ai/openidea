/**
 * IDEA's "Collapse empty tag" rule, shared by the editor's context action and the XML
 * "Empty element content" inspection: `<a></a>` becomes `<a/>`, and `<a b=1></a>`
 * becomes `<a b=1 />` so the slash does not become part of the unquoted value.
 */
import type { EditorState, Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

export const XML_LANGUAGES = new Set(["xml", "axaml", "uxml"]);

/** The tag names that are components rather than HTML elements. */
export const COMPONENT_NAMES: Record<string, RegExp> = {
  vue: /^[A-Z]|[.-]/,
  svelte: /^[A-Z]|\./,
  astro: /^[A-Z]|\./,
};

export interface EmptyTagCollapse {
  from: number;
  to: number;
  insert: string;
}

/** The text of a complete tag's name, null for a fragment or a tag without its `>`. */
export function tagName(doc: Text, tag: SyntaxNode): string | null {
  const last = tag.lastChild;
  if (!last || !/EndTag$/.test(last.name)) return null;
  const name = tag.firstChild?.nextSibling;
  if (!name || (name.from === last.from && name.to === last.to)) return null;
  return doc.sliceString(name.from, name.to);
}

const LAST_UNQUOTED = /=\s*(?:"[^"]*"|'[^']*'|([^\s"'=<>`]+))$/;

/**
 * Whether the tag text ends right after an unquoted attribute value, as in `<a b=1`.
 * IDEA's `endsWithUnquotedValue`, for the space that keeps `/>` out of the value.
 */
export function endsWithUnquotedValue(text: string): boolean {
  const match = LAST_UNQUOTED.exec(text);
  return match !== null && match[1] !== undefined;
}

/**
 * The change replacing the opening tag's `>` at `endFrom` through the closing tag ending
 * at `closeTo` with `/>` (or ` />` after an unquoted attribute value without a space).
 */
export function collapseEmptyTagChange(
  state: EditorState,
  openFrom: number,
  endFrom: number,
  closeTo: number,
  language: string,
): EmptyTagCollapse {
  const before = state.sliceDoc(openFrom, endFrom);
  const spaced = /\s$/.test(before);
  const xml = XML_LANGUAGES.has(language);
  // XML puts a space before `/>` after an unquoted value, so the slash stays out of it.
  const slash = xml ? spaced || !endsWithUnquotedValue(before) : spaced;
  return { from: endFrom, to: closeTo, insert: slash ? "/>" : " />" };
}

/**
 * The change collapsing an empty element node to a self-closing tag, or null when the
 * element has content, is incomplete, or its tags do not match.
 */
export function collapseEmptyTag(
  state: EditorState,
  element: SyntaxNode | null,
  language: string,
): EmptyTagCollapse | null {
  const open = element?.firstChild;
  const close = element?.lastChild;
  if (!open || !close || !/^(JSX)?OpenTag$/.test(open.name) || !/^(JSX)?CloseTag$/.test(close.name)) return null;
  const name = tagName(state.doc, open);
  if (name === null || name !== tagName(state.doc, close)) return null;
  // A comment in the closing tag would be lost.
  if (close.firstChild?.nextSibling?.nextSibling?.name !== close.lastChild?.name) return null;
  const xml = XML_LANGUAGES.has(language);
  if (!xml && open.name !== "JSXOpenTag" && !COMPONENT_NAMES[language]?.test(name)) return null;
  // XML keeps all whitespace; JSX and component templates drop it when it has a line break.
  const body = state.sliceDoc(open.to, close.from);
  if (body && (xml || !/^[ \t\r\n]*$/.test(body) || !body.includes("\n"))) return null;
  const end = open.lastChild;
  if (!end) return null;
  return collapseEmptyTagChange(state, open.from, end.from, close.to, language);
}

/** An empty XML element read from raw text, for tags the Lezer XML grammar rejects. */
export interface RawEmptyElement {
  from: number;
  to: number;
  /** The `>` that ends the opening tag. */
  endFrom: number;
}

const XML_NAME = /[^\s/<>="'&]+/y;

function nameAt(text: string, pos: number): { name: string; end: number } | null {
  XML_NAME.lastIndex = pos;
  const match = XML_NAME.exec(text);
  return match ? { name: match[0]!, end: pos + match[0]!.length } : null;
}

function closingAt(text: string, start: number, name: string): { to: number } | null {
  if (!text.startsWith("</", start)) return null;
  let at = start + 2;
  while (at < text.length && /\s/.test(text[at]!)) at++;
  const close = nameAt(text, at);
  if (!close || close.name !== name) return null;
  at = close.end;
  while (at < text.length && /\s/.test(text[at]!)) at++;
  return text[at] === ">" ? { to: at + 1 } : null;
}

function skipDeclaration(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const end = text.indexOf(ch, i + 1);
      if (end < 0) return text.length;
      i = end;
    } else if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) return text.length;
      i = end + 2;
    } else if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      if (depth > 0) depth--;
    } else if (ch === ">" && depth === 0) {
      return i + 1;
    }
  }
  return text.length;
}

/**
 * Empty XML elements in `text` from `<` of the opening tag through its closing `>`, with
 * nothing between the tags. Used where the XML grammar cannot read an unquoted attribute.
 */
export function rawEmptyElements(text: string): RawEmptyElement[] {
  const found: RawEmptyElement[] = [];
  const length = text.length;
  let i = 0;
  while (i < length) {
    const open = text.indexOf("<", i);
    if (open < 0) break;
    i = open;
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      i = end < 0 ? length : end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      i = end < 0 ? length : end + 3;
      continue;
    }
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      i = end < 0 ? length : end + 2;
      continue;
    }
    if (text.startsWith("<!", i)) {
      i = skipDeclaration(text, i + 2);
      continue;
    }
    if (text.startsWith("</", i)) {
      const end = text.indexOf(">", i + 2);
      i = end < 0 ? length : end + 1;
      continue;
    }
    const name = nameAt(text, i + 1);
    if (!name) {
      i++;
      continue;
    }
    let j = name.end;
    let quote = "";
    while (j < length) {
      const ch = text[j]!;
      if (quote) {
        if (ch === quote) quote = "";
        j++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j++;
        continue;
      }
      if (ch === ">" || ch === "<") break;
      j++;
    }
    if (j >= length || text[j] !== ">") {
      // A `<` inside a malformed tag starts the next tag; at the end there is nothing left.
      i = j > open ? j : open + 1;
      continue;
    }
    const after = j + 1;
    if (j > open && text[j - 1] === "/") {
      i = after;
      continue;
    }
    const close = closingAt(text, after, name.name);
    if (close) {
      found.push({ from: open, to: close.to, endFrom: j });
      i = close.to;
      continue;
    }
    i = after;
  }
  return found;
}
