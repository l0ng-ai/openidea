/**
 * Live JSON validation for `.http` / `.rest` request bodies.
 *
 * Uses an explicit-stack RFC 8259 parser (identical on V8 and WebKit) that
 * accepts `{{variable}}` placeholders in strings, values and keys so editor
 * diagnostics stay noise-free while typing, while catching syntax errors
 * (trailing commas, unquoted values, single quotes, missing colons/commas,
 * unclosed strings/containers) before sending.
 */
import type { Text } from "@codemirror/state";
import type { Diagnostic } from "@/bindings";
import { offsetsToRange } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { HTTP_JSON_BODY_PRODUCER } from "@/platform/inspections";
import { INLINE_SCRIPT, METHODS, scriptEnd } from "./scriptScan";

export { HTTP_JSON_BODY_PRODUCER };

/** Skip live UI-thread validation on very large bodies; send-time Rust validation still applies. */
const MAX_JSON_VALIDATE_CHARS = 256_000;

export interface JsonBodyError {
  /** UTF-16 offset inside the validated body text (inclusive). */
  from: number;
  /** UTF-16 offset inside the validated body text (exclusive, > from when text is non-empty). */
  to: number;
  message: string;
}

/**
 * Whether `contentType` denotes a single-document JSON payload (`application/json`,
 * `text/json`, `*+json`), excluding streaming / newline-delimited JSON
 * (`application/x-ndjson`, `application/ndjson`, `application/stream+json`,
 * `application/json-seq`) and non-JSON media types.
 */
export function isJsonMediaType(contentType: string): boolean {
  const media = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (media === "application/json" || media === "text/json") return true;
  if (media === "application/stream+json" || media === "application/x-stream+json") return false;
  const slash = media.indexOf("/");
  if (slash <= 0) return false;
  const subtype = media.slice(slash + 1);
  return subtype.length > 5 && subtype.endsWith("+json");
}

function isJsonWs(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isIdentStart(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x24;
}

function isIdentContinue(code: number): boolean {
  return isIdentStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return isDigit(code) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function isDelimiter(code: number): boolean {
  return (
    isJsonWs(code) ||
    code === 0x2c ||
    code === 0x7d ||
    code === 0x5d ||
    code === 0x3a ||
    code === 0x22 ||
    code === 0x7b ||
    code === 0x5b
  );
}

/** Whether `start` begins a `{{...}}` variable placeholder (not accidental `{{` around JSON text). */
function isPlaceholderStart(text: string, start: number): boolean {
  if (!text.startsWith("{{", start)) return false;
  let i = start + 2;
  while (i < text.length && (text.charCodeAt(i) === 0x20 || text.charCodeAt(i) === 0x09)) i++;
  if (i >= text.length) return true;
  const ch = text.charCodeAt(i);
  return ch !== 0x7b && ch !== 0x22 && ch !== 0x27 && ch !== 0x7d && ch !== 0x0a && ch !== 0x0d;
}

/** End offset of a same-line `{{...}}` variable placeholder starting at `start`, or -1 if invalid/unclosed. */
function scanTemplatePlaceholder(text: string, start: number): number {
  if (!isPlaceholderStart(text, start)) return -1;
  let i = start + 2;
  let hasContent = false;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0a || ch === 0x0d || ch === 0x7b || ch === 0x22 || ch === 0x27 || ch === 0x3a) return -1;
    if (ch === 0x7d) {
      return text.charCodeAt(i + 1) === 0x7d && hasContent ? i + 2 : -1;
    }
    if (ch !== 0x20 && ch !== 0x09) hasContent = true;
    i++;
  }
  return -1;
}

function scanNumberEnd(text: string, start: number): { ok: true; end: number } | { ok: false; at: number } {
  let i = start;
  if (text.charCodeAt(i) === 0x2d) i++;
  const c = text.charCodeAt(i);
  if (c === 0x30) {
    i++;
    if (i < text.length && isDigit(text.charCodeAt(i))) return { ok: false, at: i };
  } else if (c >= 0x31 && c <= 0x39) {
    i++;
    while (i < text.length && isDigit(text.charCodeAt(i))) i++;
  } else {
    return { ok: false, at: i };
  }
  if (i < text.length && text.charCodeAt(i) === 0x2e) {
    i++;
    if (i >= text.length || !isDigit(text.charCodeAt(i))) return { ok: false, at: i };
    while (i < text.length && isDigit(text.charCodeAt(i))) i++;
  }
  if (i < text.length && (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)) {
    i++;
    if (i < text.length && (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)) i++;
    if (i >= text.length || !isDigit(text.charCodeAt(i))) return { ok: false, at: i };
    while (i < text.length && isDigit(text.charCodeAt(i))) i++;
  }
  if (i < text.length && !isDelimiter(text.charCodeAt(i))) return { ok: false, at: i };
  return { ok: true, end: i };
}

function skipWsAt(text: string, i: number): number {
  while (i < text.length && isJsonWs(text.charCodeAt(i))) i++;
  return i;
}

function onlyWsAfter(text: string, i: number): boolean {
  return skipWsAt(text, i) === text.length;
}

function scanPrimitivePrefix(text: string, start: number): number | null {
  const placeholder = scanTemplatePlaceholder(text, start);
  if (placeholder >= 0) return placeholder;
  if (text.charCodeAt(start) === 0x2d && isPlaceholderStart(text, start + 1)) {
    const end = scanTemplatePlaceholder(text, start + 1);
    return end >= 0 ? end : null;
  }
  for (const kw of ["true", "false", "null"]) {
    if (
      text.startsWith(kw, start) &&
      (start + kw.length >= text.length || !isIdentContinue(text.charCodeAt(start + kw.length)))
    ) {
      return start + kw.length;
    }
  }
  const num = scanNumberEnd(text, start);
  return num.ok ? num.end : null;
}

function looksLikeContainerAt(text: string, start: number, topLevel: boolean, depth: number): boolean {
  if (depth >= 16 || start >= text.length) return false;
  // A body that is a single `{{payload}}` placeholder cannot be validated statically.
  if (isPlaceholderStart(text, start)) return false;
  const first = text.charCodeAt(start);
  if (first === 0x7b /* { */) {
    const i = skipWsAt(text, start + 1);
    if (i >= text.length) return false;
    const next = text.charCodeAt(i);
    if (next === 0x7d /* } */) {
      if (topLevel) return onlyWsAfter(text, i + 1);
      const after = skipWsAt(text, i + 1);
      if (after === text.length) return true;
      const c = text.charCodeAt(after);
      return c === 0x2c || c === 0x5d || c === 0x7d;
    }
    if (next === 0x22 || next === 0x27) return true;
    // Allow `{{{key}}: 1}` (templated object key) if followed by `:`.
    const placeholder = scanTemplatePlaceholder(text, i);
    if (placeholder >= 0) {
      const colon = skipWsAt(text, placeholder);
      return text.charCodeAt(colon) === 0x3a;
    }
    if (isIdentStart(next)) {
      let j = i + 1;
      while (j < text.length && isIdentContinue(text.charCodeAt(j))) j++;
      j = skipWsAt(text, j);
      if (text.charCodeAt(j) !== 0x3a) return false;
      const k = skipWsAt(text, j + 1);
      if (k >= text.length) return false;
      const val = text.charCodeAt(k);
      if (val === 0x22 || val === 0x27) return true;
      if ((val === 0x7b && !isPlaceholderStart(text, k)) || val === 0x5b)
        return looksLikeContainerAt(text, k, false, depth + 1);
      const afterPrim = scanPrimitivePrefix(text, k);
      if (afterPrim !== null) {
        const after = skipWsAt(text, afterPrim);
        if (after === text.length) return true;
        const c = text.charCodeAt(after);
        return c === 0x2c || c === 0x7d;
      }
      return false;
    }
    return false;
  }
  if (first === 0x5b /* [ */) {
    let open = 1;
    let i = skipWsAt(text, start + 1);
    while (i < text.length && text.charCodeAt(i) === 0x5b) {
      open++;
      i = skipWsAt(text, i + 1);
    }
    if (i >= text.length) return false;
    const next = text.charCodeAt(i);
    if (next === 0x5d /* ] */) {
      let closed = 0;
      let j = i;
      while (closed < open && j < text.length && text.charCodeAt(j) === 0x5d) {
        closed++;
        j = skipWsAt(text, j + 1);
      }
      if (topLevel && closed === open) return j === text.length;
      if (j === text.length) return true;
      const c = text.charCodeAt(j);
      return c === 0x2c || c === 0x5d || c === 0x7d;
    }
    if (next === 0x22 || next === 0x27) return true;
    if (next === 0x7b && !isPlaceholderStart(text, i)) return looksLikeContainerAt(text, i, false, depth + 1);
    const after = scanPrimitivePrefix(text, i);
    if (after !== null) {
      const j = skipWsAt(text, after);
      if (j === text.length || text.charCodeAt(j) === 0x2c) return true;
      if (text.charCodeAt(j) === 0x5d) {
        if (topLevel && open === 1) return onlyWsAfter(text, j + 1);
        let closed = 0;
        let k = j;
        while (closed < open && k < text.length && text.charCodeAt(k) === 0x5d) {
          closed++;
          k = skipWsAt(text, k + 1);
        }
        if (topLevel && closed === open) return k === text.length;
        if (k === text.length) return true;
        const c = text.charCodeAt(k);
        return c === 0x2c || c === 0x5d || c === 0x7d;
      }
    }
    return false;
  }
  return false;
}

/**
 * Whether a headerless `.http` request body unambiguously looks like a JSON
 * object or array (valid or malformed), mirroring `ide-http::json::looks_like_json`
 * while ignoring a lone `{{variable}}` placeholder, GraphQL queries, TOML/INI,
 * numbered logs/checklists, and plain text.
 */
export function looksLikeJsonTemplate(text: string): boolean {
  return looksLikeContainerAt(text, skipWsAt(text, 0), true, 0);
}

function readBadToken(text: string, start: number): { end: number; label: string } {
  let end = start;
  while (end < text.length) {
    const ch = text.charCodeAt(end);
    if (
      isJsonWs(ch) ||
      ch === 0x2c ||
      ch === 0x7d ||
      ch === 0x5d ||
      ch === 0x3a ||
      ch === 0x7b ||
      ch === 0x5b ||
      ch === 0x22
    )
      break;
    end++;
  }
  const raw = text.slice(start, end);
  const label = raw.length <= 32 ? raw : `${raw.slice(0, 32)}…`;
  return { end: Math.max(end, Math.min(start + 1, text.length)), label };
}

function scanSingleQuotedEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c) {
      i += 2;
      continue;
    }
    if (ch === 0x27) return i + 1;
    if (ch === 0x0a || ch === 0x0d) return i;
    i++;
  }
  return text.length;
}

function scanString(text: string, start: number): { ok: true; end: number } | { ok: false; error: JsonBodyError } {
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22 /* " */) return { ok: true, end: i + 1 };
    if (ch === 0x5c /* \ */) {
      if (i + 1 >= text.length) {
        return { ok: false, error: { from: start, to: text.length, message: tx("Unterminated string literal") } };
      }
      const esc = text.charCodeAt(i + 1);
      if (
        esc === 0x22 ||
        esc === 0x5c ||
        esc === 0x2f ||
        esc === 0x62 ||
        esc === 0x66 ||
        esc === 0x6e ||
        esc === 0x72 ||
        esc === 0x74
      ) {
        i += 2;
        continue;
      }
      if (esc === 0x75 /* u */) {
        if (
          i + 5 >= text.length ||
          !isHexDigit(text.charCodeAt(i + 2)) ||
          !isHexDigit(text.charCodeAt(i + 3)) ||
          !isHexDigit(text.charCodeAt(i + 4)) ||
          !isHexDigit(text.charCodeAt(i + 5))
        ) {
          return {
            ok: false,
            error: {
              from: i,
              to: Math.min(i + 6, text.length),
              message: tx("Invalid unicode escape in string"),
            },
          };
        }
        i += 6;
        continue;
      }
      return {
        ok: false,
        error: { from: i, to: Math.min(i + 2, text.length), message: tx("Invalid escape sequence in string") },
      };
    }
    if (ch < 0x20) {
      return {
        ok: false,
        error:
          ch === 0x0a || ch === 0x0d
            ? { from: start, to: i, message: tx("Unterminated string literal") }
            : { from: i, to: i + 1, message: tx("Unescaped control character in string") },
      };
    }
    i++;
  }
  return { ok: false, error: { from: start, to: text.length, message: tx("Unterminated string literal") } };
}

function eofSpan(text: string): { from: number; to: number } {
  let end = text.length;
  while (end > 0 && isJsonWs(text.charCodeAt(end - 1))) end--;
  const from = Math.max(0, end - 1);
  return { from, to: Math.max(from + 1, Math.min(end, text.length)) };
}

type Container = "object" | "array";
type Expect =
  | { kind: "value" }
  | { kind: "objectKeyOrClose" }
  | { kind: "objectKeyAfterComma"; commaPos: number }
  | { kind: "arrayValueOrClose" }
  | { kind: "arrayValueAfterComma"; commaPos: number }
  | { kind: "afterValue" };

/** Validates `text` as a variable-aware RFC 8259 JSON value, returning the first syntax error or `null`. */
export function validateJsonTemplate(text: string): JsonBodyError | null {
  let i = 0;
  const stack: Container[] = [];
  let expect: Expect = { kind: "value" };

  const skipWs = () => {
    while (i < text.length && isJsonWs(text.charCodeAt(i))) i++;
  };

  for (;;) {
    skipWs();
    if (expect.kind === "value" || expect.kind === "arrayValueOrClose" || expect.kind === "arrayValueAfterComma") {
      if (expect.kind === "arrayValueOrClose" && text.charCodeAt(i) === 0x5d /* ] */) {
        i++;
        stack.pop();
        expect = { kind: "afterValue" };
        continue;
      }
      if (expect.kind === "arrayValueAfterComma" && text.charCodeAt(i) === 0x5d /* ] */) {
        return { from: expect.commaPos, to: expect.commaPos + 1, message: tx("Trailing comma before ']'") };
      }
      if (i >= text.length) {
        const span = eofSpan(text);
        const top = stack[stack.length - 1];
        const message =
          top === "array"
            ? tx("Unexpected end of JSON input, expected ']'")
            : top === "object"
              ? tx("Unexpected end of JSON input, expected '}'")
              : tx("Unexpected end of JSON input");
        return { ...span, message };
      }
      if (isPlaceholderStart(text, i)) {
        const end = scanTemplatePlaceholder(text, i);
        if (end < 0) {
          return { from: i, to: Math.min(i + 2, text.length), message: tx("Unterminated variable placeholder") };
        }
        i = end;
        expect = { kind: "afterValue" };
        continue;
      }
      const b = text.charCodeAt(i);
      if (b === 0x7b /* { */) {
        i++;
        stack.push("object");
        expect = { kind: "objectKeyOrClose" };
      } else if (b === 0x5b /* [ */) {
        i++;
        stack.push("array");
        expect = { kind: "arrayValueOrClose" };
      } else if (b === 0x22 /* " */) {
        const str = scanString(text, i);
        if (!str.ok) return str.error;
        i = str.end;
        expect = { kind: "afterValue" };
      } else if (b === 0x27 /* ' */) {
        return {
          from: i,
          to: scanSingleQuotedEnd(text, i),
          message: tx("Strings in JSON must use double quotes"),
        };
      } else if (b === 0x2d /* - */ && isPlaceholderStart(text, i + 1)) {
        const end = scanTemplatePlaceholder(text, i + 1);
        if (end < 0) {
          return { from: i + 1, to: Math.min(i + 3, text.length), message: tx("Unterminated variable placeholder") };
        }
        i = end;
        expect = { kind: "afterValue" };
      } else if (b === 0x2d /* - */ || isDigit(b)) {
        const num = scanNumberEnd(text, i);
        if (num.ok) {
          i = num.end;
          expect = { kind: "afterValue" };
        } else {
          const bad = readBadToken(text, i);
          const token = bad.label;
          return {
            from: i,
            to: bad.end,
            message: /[A-DF-Za-df-z]/.test(token)
              ? tx`Invalid JSON value '${token}' (string values must be double-quoted)`
              : tx`Invalid JSON number '${token}'`,
          };
        }
      } else if (b === 0x74 /* t */ || b === 0x66 /* f */ || b === 0x6e /* n */) {
        const kw = b === 0x74 ? "true" : b === 0x66 ? "false" : "null";
        if (text.startsWith(kw, i) && (i + kw.length >= text.length || isDelimiter(text.charCodeAt(i + kw.length)))) {
          i += kw.length;
          expect = { kind: "afterValue" };
        } else {
          const bad = readBadToken(text, i);
          const token = bad.label;
          return {
            from: i,
            to: bad.end,
            message: tx`Invalid JSON value '${token}' (string values must be double-quoted)`,
          };
        }
      } else if (b === 0x7d || b === 0x5d || b === 0x2c || b === 0x3a) {
        const ch = text[i]!;
        return { from: i, to: i + 1, message: tx`Unexpected token '${ch}', expected a JSON value` };
      } else {
        const bad = readBadToken(text, i);
        const token = bad.label;
        return {
          from: i,
          to: bad.end,
          message: tx`Invalid JSON value '${token}' (string values must be double-quoted)`,
        };
      }
    } else if (expect.kind === "objectKeyOrClose" || expect.kind === "objectKeyAfterComma") {
      if (expect.kind === "objectKeyOrClose" && text.charCodeAt(i) === 0x7d /* } */) {
        i++;
        stack.pop();
        expect = { kind: "afterValue" };
        continue;
      }
      if (expect.kind === "objectKeyAfterComma" && text.charCodeAt(i) === 0x7d /* } */) {
        return { from: expect.commaPos, to: expect.commaPos + 1, message: tx("Trailing comma before '}'") };
      }
      if (i >= text.length) {
        return { ...eofSpan(text), message: tx("Unexpected end of JSON input, expected '}'") };
      }
      if (isPlaceholderStart(text, i)) {
        const end = scanTemplatePlaceholder(text, i);
        if (end < 0) {
          return { from: i, to: Math.min(i + 2, text.length), message: tx("Unterminated variable placeholder") };
        }
        i = end;
      } else if (text.charCodeAt(i) === 0x22 /* " */) {
        const str = scanString(text, i);
        if (!str.ok) return str.error;
        i = str.end;
      } else if (text.charCodeAt(i) === 0x27 /* ' */) {
        return {
          from: i,
          to: scanSingleQuotedEnd(text, i),
          message: tx("Expected double-quoted property name"),
        };
      } else {
        const bad = readBadToken(text, i);
        return { from: i, to: bad.end, message: tx("Expected double-quoted property name") };
      }
      skipWs();
      if (text.charCodeAt(i) !== 0x3a /* : */) {
        const span = i < text.length ? { from: i, to: i + 1 } : eofSpan(text);
        return { ...span, message: tx("Expected ':' after property name") };
      }
      i++;
      expect = { kind: "value" };
    } else {
      const top = stack[stack.length - 1];
      if (!top) {
        if (i < text.length) {
          const bad = readBadToken(text, i);
          return { from: i, to: bad.end, message: tx("Unexpected trailing characters after JSON value") };
        }
        return null;
      }
      if (top === "object") {
        const b = text.charCodeAt(i);
        if (b === 0x2c /* , */) {
          const commaPos = i;
          i++;
          expect = { kind: "objectKeyAfterComma", commaPos };
        } else if (b === 0x7d /* } */) {
          i++;
          stack.pop();
          expect = { kind: "afterValue" };
        } else if (i >= text.length) {
          return { ...eofSpan(text), message: tx("Unexpected end of JSON input, expected '}'") };
        } else {
          return { from: i, to: Math.min(i + 1, text.length), message: tx("Expected ',' or '}'") };
        }
      } else {
        const b = text.charCodeAt(i);
        if (b === 0x2c /* , */) {
          const commaPos = i;
          i++;
          expect = { kind: "arrayValueAfterComma", commaPos };
        } else if (b === 0x5d /* ] */) {
          i++;
          stack.pop();
          expect = { kind: "afterValue" };
        } else if (i >= text.length) {
          return { ...eofSpan(text), message: tx("Unexpected end of JSON input, expected ']'") };
        } else {
          return { from: i, to: Math.min(i + 1, text.length), message: tx("Expected ',' or ']'") };
        }
      }
    }
  }
}

const REQUEST_METHOD = new Set(METHODS);

function looksLikeUrl(t: string): boolean {
  return (
    t.startsWith("http://") ||
    t.startsWith("https://") ||
    t.startsWith("{{") ||
    (t.startsWith("/") && !t.startsWith("//"))
  );
}

function looksLikeCustomTarget(t: string): boolean {
  return /^(?:[\w+.-]+:\/\/|[\w.-]+:\d+(?:[/?#]|$)|\/(?!\/)|\{\{)/.test(t);
}

function isCustomMethod(s: string): boolean {
  return /^[A-Z][A-Z0-9_-]*$/.test(s);
}

function isRequestLine(line: string): { method: string; target: string } | null {
  const t = line.trim();
  if (!t) return null;
  const ws = /[ \t]/.exec(t);
  const first = ws ? t.slice(0, ws.index) : t;
  const rest = ws ? t.slice(ws.index).trim() : "";
  if (REQUEST_METHOD.has(first)) {
    return rest ? { method: first, target: stripHttpVersion(rest) } : null;
  }
  if (isCustomMethod(first) && looksLikeCustomTarget(rest)) {
    return { method: first, target: stripHttpVersion(rest) };
  }
  if (looksLikeUrl(t)) {
    return { method: "GET", target: stripHttpVersion(t) };
  }
  return null;
}

function stripHttpVersion(target: string): string {
  const m = /\s+(HTTP\/\S+)$/.exec(target);
  return m ? target.slice(0, m.index).trim() : target;
}

function isComment(line: string): boolean {
  const t = line.trimStart();
  return t.startsWith("#") || t.startsWith("//");
}

function isDirectiveLine(line: string): boolean {
  const t = line.trimStart();
  return /^@(?:[\w.-]+)\s*=/.test(t) || /^(?:import|run)\s+\S/.test(t) || t.startsWith("< ");
}

interface BodyLine {
  from: number;
  text: string;
}

interface ParsedBodyBlock {
  lines: BodyLine[];
  explicitJson: boolean;
}

/** Extracts inline JSON-eligible body ranges directly from a `.http` / `.rest` document. */
function findJsonBodyBlocks(doc: Text): ParsedBodyBlock[] {
  const out: ParsedBodyBlock[] = [];
  const total = doc.lines;
  let lineNo = 1;

  while (lineNo <= total) {
    // Collect one `###`-delimited block [blockStart..blockEnd].
    const blockStart = lineNo;
    while (lineNo <= total && !/^\s*###/.test(doc.line(lineNo).text)) lineNo++;
    const blockEnd = lineNo - 1;
    if (lineNo <= total) lineNo++; // consume separator

    // 1. Preamble: find request line while skipping inline scripts, comments, directives.
    let n = blockStart;
    let reqMethod = "";
    let reqTarget: string | null = null;
    while (n <= blockEnd) {
      const text = doc.line(n).text;
      if (INLINE_SCRIPT.test(text)) {
        const after = text.slice(INLINE_SCRIPT.exec(text)![0].length);
        if (scriptEnd(after) < 0) {
          n++;
          while (n <= blockEnd && scriptEnd(doc.line(n).text) < 0) n++;
        }
        n++;
        continue;
      }
      if (!text.trim() || isComment(text) || isDirectiveLine(text)) {
        n++;
        continue;
      }
      const req = isRequestLine(text);
      if (req) {
        reqMethod = req.method;
        reqTarget = req.target;
        n++;
        break;
      }
      n++;
    }
    if (reqTarget === null) continue;

    // 2. Indented URL continuation lines.
    while (n <= blockEnd) {
      const text = doc.line(n).text;
      if (INLINE_SCRIPT.test(text)) break;
      const trimmed = stripHttpVersion(text.trim());
      const continues = reqTarget.endsWith("?") || reqTarget.endsWith("&") || /^[?&/]/.test(trimmed);
      if (/^[ \t]/.test(text) && trimmed && continues) {
        reqTarget += trimmed;
        n++;
      } else {
        break;
      }
    }

    // 3. Headers up to first blank line.
    let contentType: string | null = null;
    while (n <= blockEnd) {
      const text = doc.line(n).text;
      if (INLINE_SCRIPT.test(text)) {
        const after = text.slice(INLINE_SCRIPT.exec(text)![0].length);
        if (scriptEnd(after) < 0) {
          n++;
          while (n <= blockEnd && scriptEnd(doc.line(n).text) < 0) n++;
        }
        n++;
        continue;
      }
      if (!text.trim()) {
        n++;
        break;
      }
      if (!isComment(text)) {
        const colon = text.indexOf(":");
        if (colon > 0) {
          const name = text.slice(0, colon).trim();
          if (name && !/\s/.test(name) && name.toLowerCase() === "content-type" && contentType === null) {
            contentType = text.slice(colon + 1).trim();
          }
        }
      }
      n++;
    }
    if (n > blockEnd) continue;

    // Check only the media type before `;`, matching `ide-http::exec::media_type`:
    // a templated media type (`Content-Type: {{ct}}`) is unknown statically so skip it,
    // while templated parameters (`application/json; charset={{c}}`) still resolve statically.
    let explicitJson = false;
    if (contentType !== null) {
      const media = (contentType.split(";")[0] ?? "").trim();
      if (media.includes("{{") || !isJsonMediaType(media)) continue;
      explicitJson = true;
    } else if (reqMethod === "GRAPHQL") {
      continue;
    }

    // 4. Body lines up to handlers/scripts; skip blocks containing `< file` includes.
    const rawLines: BodyLine[] = [];
    let hasFileInclude = false;
    while (n <= blockEnd) {
      const line = doc.line(n);
      const text = line.text;
      const trimmed = text.trimStart();
      if (INLINE_SCRIPT.test(text)) {
        const after = text.slice(INLINE_SCRIPT.exec(text)![0].length);
        if (scriptEnd(after) < 0) {
          n++;
          while (n <= blockEnd && scriptEnd(doc.line(n).text) < 0) n++;
        }
        n++;
        continue;
      }
      if (trimmed.startsWith("<>") || trimmed.startsWith(">>") || trimmed.startsWith("> ")) {
        n++;
        continue;
      }
      if (trimmed.startsWith("< ")) {
        hasFileInclude = true;
        break;
      }
      rawLines.push({ from: line.from, text });
      n++;
    }
    if (hasFileInclude) continue;

    // WebSocket and client-streaming gRPC requests separate messages with `===` lines.
    const frames: BodyLine[][] = [];
    if (reqMethod === "WEBSOCKET" || reqMethod === "GRPC") {
      let current: BodyLine[] = [];
      for (const line of rawLines) {
        if (/^\s*===(?:\s|$)/.test(line.text)) {
          frames.push(current);
          current = [];
        } else {
          current.push(line);
        }
      }
      frames.push(current);
    } else {
      frames.push(rawLines);
    }

    for (const frame of frames) {
      while (frame.length > 0 && !frame[frame.length - 1]!.text.trim()) frame.pop();
      let lead = 0;
      while (lead < frame.length && !frame[lead]!.text.trim()) lead++;
      const lines = lead > 0 ? frame.slice(lead) : frame;
      if (lines.length === 0) continue;

      let chars = lines.length - 1;
      for (const line of lines) chars += line.text.length;
      if (chars > MAX_JSON_VALIDATE_CHARS) continue;
      out.push({ lines, explicitJson });
    }
  }
  return out;
}

/** Maps a UTF-16 offset in `lines.map(l => l.text).join("\n")` back to a document offset. */
function bodyOffsetToDoc(lines: BodyLine[], offset: number): number {
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const end = cursor + line.text.length;
    if (offset <= end) return line.from + (offset - cursor);
    cursor = end + 1; // "\n"
  }
  const last = lines[lines.length - 1]!;
  return last.from + last.text.length;
}

/** Computes JSON body diagnostics for every applicable request in a `.http` / `.rest` document. */
export function httpJsonBodyDiagnostics(doc: Text): Diagnostic[] {
  const items: Diagnostic[] = [];
  for (const block of findJsonBodyBlocks(doc)) {
    const body = block.lines.map((l) => l.text).join("\n");
    if (!block.explicitJson && !looksLikeJsonTemplate(body)) continue;
    const error = validateJsonTemplate(body);
    if (!error) continue;
    const from = bodyOffsetToDoc(block.lines, error.from);
    const to = Math.max(from + 1, bodyOffsetToDoc(block.lines, error.to));
    items.push({
      range: offsetsToRange(doc, from, Math.min(to, doc.length)),
      severity: "error",
      message: error.message,
      source: "HTTP Client",
      code: null,
    });
  }
  return items;
}
