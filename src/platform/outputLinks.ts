/**
 * Clickable locations in run output: compiler diagnostics and stack traces for
 * common toolchains, plus URLs. Positions are 1-based as printed; consumers
 * convert to the IDE's 0-based lines.
 */
import { onOtherShare, shareRoot } from "@/platform/paths";
import { CJK_PUNCTUATION, fileUrlTarget } from "@/platform/urlText";

export interface FileTarget {
  /** As printed (relative, absolute or a bare file name). */
  path: string;
  /** Last token of a possible spaced path, in case the prefix was part of the message. */
  fallbackPath?: string;
  line?: number;
  col?: number;
  /**
   * `path`: resolve against the run directory; `name`: a file name from a JVM
   * stack frame — look it up in the project (`path` then is the file under its
   * package directory, `com/acme/OrderController.kt`, when the frame names the class);
   * `rubyTest`: a Minitest test with no file in its output — `className` is its class, `path` its
   * method name — found by searching the project (`rubyTests.ts`);
   * `pythonModule`: a Python test reported by its dotted module name, not a file path.
   */
  resolve: "path" | "name" | "rubyTest" | "pythonModule";
  /** JVM frames: the class's binary name (`com.acme.OrderController$Inner`). */
  className?: string;
  /** A logger's class, its package maybe shortened, rather than a stack frame's file. */
  jvmClass?: boolean;
  /** What the logger printed after the class, to find the statement that logged it. */
  logged?: string;
  /**
   * No line: the describe chain and name of a JS test (Cypress prints no line), or the class chain
   * and name of a Python test, found in the file.
   */
  test?: string[];
}

/**
 * The target of a JVM stack frame `at com.acme.Foo.bar(Foo.kt:22)`: the file
 * under its package directory, so frames resolve by fully qualified class name
 * (as in IDEA), not by a bare file name that several packages may share.
 */
export function jvmFrameTarget(className: string | undefined, file: string, line: number | undefined): FileTarget {
  const pkg = className?.includes(".") ? className.slice(0, className.lastIndexOf(".")).replace(/\./g, "/") : "";
  return {
    path: pkg ? `${pkg}/${file}` : file,
    line,
    resolve: "name",
    ...(className ? { className } : {}),
  };
}

export type OutputLink =
  | { kind: "url"; start: number; end: number; url: string }
  | { kind: "file"; start: number; end: number; target: FileTarget };

const num = (s: string | undefined) => (s ? Number(s) : undefined);

// All link matchers anchor on a fixed delimiter or bounded suffix so scanning
// stays strictly linear even on multi-kilobyte lines with no matches.
const URL_RE = new RegExp(`\\bhttps?:\\/\\/[^\\s<>"'\`${CJK_PUNCTUATION}]+`, "g");
// Node prints ES modules this way, with spaces and other characters percent-encoded.
// A name's own `?` and `#` are encoded too: a bare one starts a query or a hash, not part of the file.
const FILE_URL_RE = new RegExp(
  `\\bfile:\\/\\/\\/(?:[A-Za-z]:\\/)?[^\\s:?#<>"'\`${CJK_PUNCTUATION}]+:\\d+(?::\\d+)?(?![\\w/])`,
  "g",
);
const PYTHON_RE = /File "([^"]+)", line (\d+)/g;
const JVM_FRAME_RE = /\(([\p{L}\p{M}\w$.-]+\.(?:java|kt|kts|scala|groovy|clj)):(\d+)\)/gu;
/** `com.acme.OrderService`, `c.a.OrderService$Item`: a lower-case package, in full or shortened, and a class. */
const LOGGER_CLASS_RE =
  /(?:^|[^\p{L}\p{M}\p{N}_$./\\-])((?:[\p{Ll}_][\p{L}\p{M}\p{N}_$]*\.)+\p{Lu}[\p{L}\p{M}\p{N}_$]*)/gu;
/** The line a layout prints after the class: `Foo:42`, `Foo.save:42`, `Foo.save - [save,42]`. */
const LOGGER_LINE_RE =
  /^(?:\.[\p{L}_$<][\p{L}\p{M}\p{N}_$>]*)?(?::(\d+)(?![\d:.])|\s*(?:-\s*)?\[[\p{L}_$<][\p{L}\p{M}\p{N}_$>]*[,:]\s?(\d+)\])/u;
/** `c.a.Foo:42`, `c.a.Foo.save:42` in a log line: a class and a line rather than a file name. */
const LOGGER_LOCATION_RE =
  /^(?:[\p{Ll}_][\p{L}\p{M}\p{N}_$]*\.)+\p{Lu}[\p{L}\p{M}\p{N}_$]*(?:\.(?!(?:java|kts?|scala|groovy|clj)$)[\p{L}\p{M}\p{N}_$]+)?$/u;
const LOG_LEVEL_RE = /\b(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b/i;
const NODE_SUFFIX_RE = /(\.[A-Za-z]\w{0,9}):(\d+):(\d+)/g;
const GENERIC_SUFFIX_RE = /(\.[A-Za-z]\w{0,9})(?::\[?(\d+)(?::(\d+)|,(\d+)\])?|\((\d+)(?:,(\d+))?\))/g;

function isWord(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isAsciiLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isSlash(c: number): boolean {
  return c === 47 || c === 92;
}

const LETTER = /^[\p{L}\p{M}]$/u;

/** A letter or combining mark of any script other than ASCII at `i`, either half of a surrogate pair included. */
function isNonAsciiLetterAt(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  if (c < 128) return false;
  if (c < 0xd800 || c > 0xdfff) return LETTER.test(text[i]!);
  const cp = text.codePointAt(c >= 0xdc00 ? i - 1 : i) ?? 0;
  return cp > 0xffff && LETTER.test(String.fromCodePoint(cp));
}

function isJvmClassCharAt(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  return isWord(c) || c === 36 || isNonAsciiLetterAt(text, i);
}

function isJvmMethodCharAt(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  return isJvmClassCharAt(text, i) || c === 60 || c === 62 || c === 45;
}

function isPathSegChar(c: number): boolean {
  return isWord(c) || c === 46 || c === 64 || c === 43 || c === 45;
}

/** Allowed inside a folder's brackets only: `[id=integer]` (SvelteKit), `(home,search)` (Expo Router). */
function isRouteParamChar(c: number): boolean {
  return c === 61 || c === 44;
}

function isGenericBoundaryBlock(c: number): boolean {
  return isWord(c) || c === 47 || c === 46 || c === 126 || c === 45;
}

/** Extracts `com.acme.Foo` from `…com.acme.Foo.bar(` immediately before `parenIdx`. */
function jvmClassBefore(text: string, parenIdx: number): string | undefined {
  let methodStart = parenIdx;
  while (methodStart > 0 && isJvmMethodCharAt(text, methodStart - 1)) methodStart--;
  if (methodStart === parenIdx || methodStart === 0 || text.charCodeAt(methodStart - 1) !== 46) return undefined;
  const dotIdx = methodStart - 1;
  let pos = dotIdx;
  let classStart = dotIdx;
  for (;;) {
    let i = pos;
    while (i > 0 && isJvmClassCharAt(text, i - 1)) i--;
    // The outermost name stays ASCII: CJK text runs into a frame without a space.
    if (i === 0 || text.charCodeAt(i - 1) !== 46) {
      i = pos;
      while (i > 0 && (isWord(text.charCodeAt(i - 1)) || text.charCodeAt(i - 1) === 36)) i--;
    }
    if (i === pos) break;
    classStart = i;
    if (i > 0 && text.charCodeAt(i - 1) === 46) pos = i - 1;
    else break;
  }
  return classStart < dotIdx ? text.slice(classStart, dotIdx) : undefined;
}

/**
 * Start of the path name that ends at `end`. A name after a separator may hold any letters
 * (`src/组件/App.tsx`, `C:\Users\José\a.js`) and balanced brackets (`app/(shop)/[...slug]/page.tsx`);
 * other names stay plain ASCII, as CJK text and `[tag]` prefixes run into a path without a space
 * (`在src/a.ts:3行`).
 */
function nameStart(text: string, end: number, minStart: number): number {
  // File names are at most 255 bytes long; the cap keeps a long line of CJK text cheap to scan.
  const min = Math.max(minStart, end - 255);
  const openers: number[] = [];
  let start = end;
  for (let i = end; i > min; i--) {
    const c = text.charCodeAt(i - 1);
    if (c === 93 || c === 41) openers.push(c === 93 ? 91 : 40);
    else if (c === 91 || c === 40) {
      if (openers.pop() !== c) break;
    } else if (!isPathSegChar(c) && !isNonAsciiLetterAt(text, i - 1) && !(openers.length > 0 && isRouteParamChar(c))) {
      break;
    }
    if (openers.length === 0) start = i - 1;
  }
  // `turbopack:///[project]/src/a.ts`, `webpack-internal:///(rsc)/./src/a.ts`: a bundler's label, not a folder.
  const label =
    (text[start] === "[" || text[start] === "(") && (text.endsWith(":///", start) || text.endsWith("://", start));
  if (start < end && start > minStart && isSlash(text.charCodeAt(start - 1)) && !label) return start;
  start = end;
  while (start > minStart && isPathSegChar(text.charCodeAt(start - 1))) start--;
  return start;
}

/**
 * Walk back from the extension to the path start, stopping at the previous
 * match or an earlier link. Keep the last token when the prefix is ambiguous.
 */
function findPathStart(
  text: string,
  dotIdx: number,
  extEnd: number,
  minStart: number,
  free: (s: number, e: number) => boolean,
): { start: number; fallbackPath?: string } | null {
  const segStart = nameStart(text, dotIdx, minStart);
  if (segStart === dotIdx) return null;
  if (text.charCodeAt(segStart) === 46) {
    let stemStart = segStart + 1;
    while (stemStart < dotIdx && text.charCodeAt(stemStart) === 46) stemStart++;
    return stemStart < dotIdx ? { start: stemStart } : null;
  }
  let pos = segStart;
  while (pos > minStart && isSlash(text.charCodeAt(pos - 1))) {
    const slashIdx = pos - 1;
    const seg = nameStart(text, slashIdx, minStart);
    if (seg < slashIdx) {
      pos = seg;
      continue;
    }
    if (
      slashIdx - 2 >= minStart &&
      text.charCodeAt(slashIdx - 1) === 58 &&
      isAsciiLetter(text.charCodeAt(slashIdx - 2))
    ) {
      pos = slashIdx - 2;
    } else if (text.charCodeAt(slashIdx) === 47) {
      pos = slashIdx - 1 >= minStart && text.charCodeAt(slashIdx - 1) === 126 ? slashIdx - 1 : slashIdx;
    }
    break;
  }
  const wider = spacedPathStart(text, pos, dotIdx, minStart);
  // A path in a URL's query can look like the beginning of the next file link.
  return wider < pos && free(wider, pos) ? { start: wider, fallbackPath: text.slice(pos, extEnd) } : { start: pos };
}

/** Extend the last token only when an earlier token has a clear path prefix. */
function spacedPathStart(text: string, start: number, dotIdx: number, minStart: number): number {
  const rooted = /^(?:[A-Za-z]:[\\/]|~?\/|\.{1,2}[\\/])/;
  if (text[start - 1] !== " " || rooted.test(text.slice(start, start + 3))) return start;
  let pos = start;
  while (pos > minStart && text[pos - 1] === " ") {
    while (pos > minStart && text[pos - 1] === " ") pos--;
    const end = pos;
    while (pos > minStart && (isPathSegChar(text.charCodeAt(pos - 1)) || isSlash(text.charCodeAt(pos - 1)))) pos--;
    if (pos === end) break;
    // Treat stack and diagnostic markers between paths as message boundaries.
    const token = text.slice(pos, end);
    if (/^(?:at|error|warning|failed|while)$/i.test(token)) break;
    // "Next.js App/src" can be a directory, "build.log failed on" ends a path.
    if (/\.[A-Za-z]\w{0,9}$/.test(token) && (end < start - 1 || !/[\\/]/.test(text.slice(start, dotIdx)))) break;
    if (text.startsWith("///", pos) && text.endsWith("file:", pos)) return pos + 2;
    if (text.startsWith("//", pos)) break;
    if (
      isSlash(text.charCodeAt(pos)) &&
      pos >= minStart + 2 &&
      text[pos - 1] === ":" &&
      (pos === minStart + 2 || !isPathSegChar(text.charCodeAt(pos - 3))) &&
      isAsciiLetter(text.charCodeAt(pos - 2))
    ) {
      return pos - 2;
    }
    if (pos > minStart && text[pos - 1] === "~" && text[pos] === "/") return pos - 1;
    if (rooted.test(token)) return pos;
    if (/[\\/]/.test(token)) {
      let before = pos;
      while (before > minStart && (text[before - 1] === " " || text[before - 1] === "\t")) before--;
      if (before === 0 || text[before - 1] === "(") return pos;
      if (before < pos && text.endsWith("at", before) && (before === 2 || /\s/.test(text[before - 3]!))) return pos;
    }
  }
  return start;
}

function trimUrl(url: string): string {
  let end = url.length;
  let unopenedParens = 0;
  let unopenedBrackets = 0;
  for (let i = 0; i < end; i++) {
    const c = url.charCodeAt(i);
    if (c === 40) unopenedParens--;
    else if (c === 41) unopenedParens++;
    else if (c === 91) unopenedBrackets--;
    else if (c === 93) unopenedBrackets++;
  }
  while (end > 0) {
    const last = url[end - 1]!;
    if (".,;:!?'\"".includes(last)) {
      end--;
      continue;
    }
    if (last === ")" && unopenedParens > 0) {
      unopenedParens--;
      end--;
      continue;
    }
    if (last === "]" && unopenedBrackets > 0) {
      unopenedBrackets--;
      end--;
      continue;
    }
    break;
  }
  return end === url.length ? url : url.slice(0, end);
}

/** Merges sorted non-overlapping `added` links into sorted non-overlapping `existing` links. */
export function mergeLinks(existing: OutputLink[], added: OutputLink[]): OutputLink[] {
  if (added.length === 0) return existing;
  if (existing.length === 0) return added;
  const out: OutputLink[] = [];
  let i = 0;
  let j = 0;
  while (i < existing.length && j < added.length) {
    if (existing[i]!.start <= added[j]!.start) out.push(existing[i++]!);
    else out.push(added[j++]!);
  }
  while (i < existing.length) out.push(existing[i++]!);
  while (j < added.length) out.push(added[j++]!);
  return out;
}

/** Linear overlap filter for sorted candidate links against sorted `existing` links. */
function makeOverlapFilter(existing: readonly OutputLink[]): (s: number, e: number) => boolean {
  if (existing.length === 0) return () => true;
  let cursor = 0;
  return (s: number, e: number) => {
    while (cursor < existing.length && existing[cursor]!.end <= s) cursor++;
    return cursor >= existing.length || existing[cursor]!.start >= e;
  };
}

/** Finds non-overlapping links in `text`; earlier (more specific) patterns win. */
export function findOutputLinks(text: string): OutputLink[] {
  // Lifting this limit made streaming wide rows full of links drop frames in WebKit.
  if (text.length > 4000) return [];
  const hasColon = text.includes(":");
  const hasParen = text.includes("(");
  const hasDot = text.includes(".");
  const hasPython = text.includes('File "');
  if (!hasColon && !hasParen && !hasPython) return [];

  let links: OutputLink[] = [];

  if (hasColon && text.includes("://")) {
    URL_RE.lastIndex = 0;
    for (let m = URL_RE.exec(text); m; m = URL_RE.exec(text)) {
      const url = trimUrl(m[0]);
      links.push({ kind: "url", start: m.index, end: m.index + url.length, url });
    }
  }

  if (hasColon && text.includes("file:///")) {
    const free = makeOverlapFilter(links);
    const added: OutputLink[] = [];
    FILE_URL_RE.lastIndex = 0;
    for (let m = FILE_URL_RE.exec(text); m; m = FILE_URL_RE.exec(text)) {
      const start = m.index;
      const end = start + m[0].length;
      const target = fileUrlTarget(m[0]);
      if (target && free(start, end)) added.push({ kind: "file", start, end, target: { ...target, resolve: "path" } });
    }
    links = mergeLinks(links, added);
  }

  if (hasPython) {
    const free = makeOverlapFilter(links);
    const added: OutputLink[] = [];
    PYTHON_RE.lastIndex = 0;
    for (let m = PYTHON_RE.exec(text); m; m = PYTHON_RE.exec(text)) {
      const start = m.index;
      const end = start + m[0].length;
      if (free(start, end)) {
        added.push({ kind: "file", start, end, target: { path: m[1]!, line: num(m[2]), resolve: "path" } });
      }
    }
    links = mergeLinks(links, added);
  }

  if (hasParen && hasColon && hasDot) {
    const free = makeOverlapFilter(links);
    const added: OutputLink[] = [];
    JVM_FRAME_RE.lastIndex = 0;
    for (let m = JVM_FRAME_RE.exec(text); m; m = JVM_FRAME_RE.exec(text)) {
      const parenIdx = m.index;
      const file = m[1]!;
      const lineStr = m[2]!;
      const start = parenIdx + 1;
      const end = start + file.length + 1 + lineStr.length;
      if (free(start, end)) {
        added.push({
          kind: "file",
          start,
          end,
          target: jvmFrameTarget(jvmClassBefore(text, parenIdx), file, num(lineStr)),
        });
      }
    }
    links = mergeLinks(links, added);
  }

  if (hasColon && hasDot) {
    const free = makeOverlapFilter(links);
    const added: OutputLink[] = [];
    NODE_SUFFIX_RE.lastIndex = 0;
    let minStart = 0;
    for (let m = NODE_SUFFIX_RE.exec(text); m; m = NODE_SUFFIX_RE.exec(text)) {
      const dotIdx = m.index;
      const extEnd = dotIdx + m[1]!.length;
      const end = dotIdx + m[0].length;
      const found = findPathStart(text, dotIdx, extEnd, minStart, free);
      if (!found) continue;
      const { start: pathStart, fallbackPath } = found;
      let start = pathStart;
      let filePathStart = pathStart;
      if (pathStart >= minStart + 7 && text.startsWith("file://", pathStart - 7)) {
        start = pathStart - 7;
      } else if (
        text.charCodeAt(pathStart) === 47 &&
        pathStart + 1 < dotIdx &&
        pathStart >= minStart + 6 &&
        text.startsWith("file://", pathStart - 6)
      ) {
        start = pathStart - 6;
        filePathStart = pathStart + 1;
      }
      minStart = end;
      if (free(start, end)) {
        added.push({
          kind: "file",
          start,
          end,
          target: {
            path: text.slice(filePathStart, extEnd),
            fallbackPath,
            line: num(m[2]),
            col: num(m[3]),
            resolve: "path",
          },
        });
      }
    }
    links = mergeLinks(links, added);
  }

  if (hasDot && (hasColon || hasParen)) {
    const free = makeOverlapFilter(links);
    const added: OutputLink[] = [];
    GENERIC_SUFFIX_RE.lastIndex = 0;
    let minStart = 0;
    for (let m = GENERIC_SUFFIX_RE.exec(text); m; m = GENERIC_SUFFIX_RE.exec(text)) {
      const dotIdx = m.index;
      const extEnd = dotIdx + m[1]!.length;
      const end = dotIdx + m[0].length;
      const found = findPathStart(text, dotIdx, extEnd, minStart, free);
      if (!found) continue;
      const { start: pathStart, fallbackPath } = found;
      const start = pathStart >= minStart + 7 && text.endsWith("file://", pathStart) ? pathStart - 7 : pathStart;
      minStart = end;
      if (start > 0 && isGenericBoundaryBlock(text.charCodeAt(start - 1))) continue;
      const path = text.slice(pathStart, extEnd);
      if (m[2] && LOGGER_LOCATION_RE.test(path) && LOG_LEVEL_RE.test(text)) continue;
      if (free(start, end)) {
        added.push({
          kind: "file",
          start,
          end,
          target: {
            path,
            fallbackPath,
            line: num(m[2] ?? m[5]),
            col: num(m[3] ?? m[4] ?? m[6]),
            resolve: "path",
          },
        });
      }
    }
    links = mergeLinks(links, added);
  }

  return links;
}

/**
 * The class names a JVM logger printed in a log line, not looked up yet. The console asks for them
 * when a line is hovered: doing it while output streams in would slow a busy console down.
 */
export function findJvmLoggerLinks(text: string): OutputLink[] {
  // A stack frame links its file already.
  if (text.length > 4000 || !LOG_LEVEL_RE.test(text) || /^\s*at\s/.test(text)) return [];
  const links = findOutputLinks(text);
  const free = makeOverlapFilter(links);
  const found: OutputLink[] = [];
  for (const m of text.matchAll(LOGGER_CLASS_RE)) {
    const className = m[1]!;
    const end = m.index + m[0].length;
    const start = end - className.length;
    if (!free(start, end)) continue;
    // `com.acme.Foo.bar(Foo.java:42)`: the line of its own link.
    const frame = links.find((l) => l.kind === "file" && l.target.className === className);
    const printed = LOGGER_LINE_RE.exec(text.slice(end, end + 200));
    found.push({
      kind: "file",
      start,
      end,
      target: {
        path: className,
        line: frame?.kind === "file" ? frame.target.line : num(printed?.[1] ?? printed?.[2]),
        resolve: "name",
        className,
        jvmClass: true,
        logged: text.slice(end),
      },
    });
  }
  return found;
}

/**
 * Joins `path` onto `base` (POSIX), normalising `.`/`..`. Absolute paths are kept, except that one
 * naming a network share `base` is not on loses the share: run output must not lead there.
 */
export function joinPath(base: string, path: string): string {
  const p = path.replace(/\\/g, "/").replace(/^file:\/\//, "");
  const full = p.startsWith("/") || /^[A-Za-z]:\//.test(p) ? p : `${base.replace(/\/+$/, "")}/${p}`;
  const share = onOtherShare(full, base) ? "" : shareRoot(full);
  const out: string[] = [];
  for (const seg of full.slice(share.length).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  if (share) return [shareRoot(base), ...out].join("/");
  return (/^[A-Za-z]:$/.test(out[0] ?? "") ? "" : "/") + out.join("/");
}
