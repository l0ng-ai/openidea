/**
 * Jinja2 template scanning shared by the variable and macro completions and macro navigation:
 * the `{% %}` tags and `{{ }}` expressions of a template, skipping comments and raw/`comment`
 * blocks. Scans are cached per document version.
 */
import type { Text } from "@codemirror/state";

export interface JinjaToken {
  /** Offset of `{%` or `{{`. */
  start: number;
  /** Offset just past the opening delimiter. */
  contentStart: number;
  /** Offset of the closing delimiter, or the end of the text when unclosed. */
  contentEnd: number;
  /** Offset past the closing delimiter when closed, else the end of the text. */
  end: number;
  closed: boolean;
}

export interface JinjaScan {
  tags: JinjaToken[];
  expressions: JinjaToken[];
}

const RAW_OPEN = /^\s*[-+]?\s*raw\s*[-+]?\s*$/;
const COMMENT_OPEN = /^\s*[-+]?\s*comment\s*[-+]?\s*$/;
const END_RAW = /\{%[-+]?\s*endraw\s*[-+]?%\}/;
const END_COMMENT = /\{%[-+]?\s*endcomment\s*[-+]?%\}/;

function nextDelimiter(text: string, from: number): number {
  let best = -1;
  for (const open of ["{{", "{%", "{#"]) {
    const at = text.indexOf(open, from);
    if (at >= 0 && (best < 0 || at < best)) best = at;
  }
  return best;
}

/** Offset of `close` from `from`, skipping quoted strings; -1 when unclosed. */
function closeOf(text: string, from: number, close: string): number {
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (text.startsWith(close, i)) {
      return i;
    }
  }
  return -1;
}

/** Whether a Jinja string literal is open between `from` and `at`. */
export function inString(text: string, from: number, at: number): boolean {
  let quote: string | null = null;
  for (let i = from; i < at && i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    }
  }
  return quote !== null;
}

/** The `{% %}` tags and `{{ }}` expressions of a template, skipping comments and raw/comment blocks. */
export function scanJinja(text: string): JinjaScan {
  const tags: JinjaToken[] = [];
  const expressions: JinjaToken[] = [];
  let i = 0;
  while (i < text.length) {
    const at = nextDelimiter(text, i);
    if (at < 0) break;
    const open = text.slice(at, at + 2);
    if (open === "{#") {
      const close = text.indexOf("#}", at + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    const close = closeOf(text, at + 2, open === "{{" ? "}}" : "%}");
    const token: JinjaToken = {
      start: at,
      contentStart: at + 2,
      contentEnd: close < 0 ? text.length : close,
      end: close < 0 ? text.length : close + 2,
      closed: close >= 0,
    };
    if (open === "{{") {
      expressions.push(token);
      i = token.end;
      continue;
    }
    const content = text.slice(token.contentStart, token.contentEnd);
    const raw = RAW_OPEN.test(content);
    if (raw || COMMENT_OPEN.test(content)) {
      if (close < 0) break;
      const endTag = raw ? END_RAW : END_COMMENT;
      const end = endTag.exec(text.slice(close + 2));
      i = end ? close + 2 + end.index + end[0].length : text.length;
      continue;
    }
    tags.push(token);
    if (close < 0) break;
    i = token.end;
  }
  return { tags, expressions };
}

export interface DocScan {
  text: string;
  scan: JinjaScan;
}

/**
 * Per-document scan cache keyed by the immutable CodeMirror `Text`: every edit yields a new
 * `Text`, so a cached scan always matches its document exactly and old entries are collected
 * with the document that owned them. The variable and macro completion sources run on the same
 * editor, so this turns the document into a string and scans it once per edit instead of twice.
 */
const scans = new WeakMap<Text, DocScan>();

/** The document text and its scan, computed once per document version. */
export function docScan(doc: Text): DocScan {
  let cached = scans.get(doc);
  if (!cached) {
    const text = doc.toString();
    cached = { text, scan: scanJinja(text) };
    scans.set(doc, cached);
  }
  return cached;
}
