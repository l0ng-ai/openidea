/**
 * Spock run targets of a Groovy file: the feature methods of its specifications (`def "adds two numbers"()`)
 * and the classes holding them. Spock tells a feature from a helper method by its blocks, so a feature here is
 * a method with a `given:`, `when:`, `expect:`… label in its body, whichever base specification
 * (`Specification`, `GebSpec`, the project's own) the class extends.
 */
import type { RunTarget } from "./targets";

const IDENT = String.raw`[\p{ID_Start}$_][\p{ID_Continue}$]*`;
const TOKEN_RE = new RegExp(String.raw`[{}()[\]]|"[^"]*"|${IDENT}`, "gu");
const TYPE_RE = new RegExp(String.raw`(class|interface|trait|enum)\s+(${IDENT})([^{}]*)\{`, "uy");
/** Methods Spock calls around features; blocks in them mean nothing. */
const FIXTURES = new Set(["setup", "cleanup", "setupSpec", "cleanupSpec"]);
const PACKAGE_RE = new RegExp(String.raw`^\s*package\s+(${IDENT}(?:\.${IDENT})*)`, "mu");
const PARAMS_RE = /\s*\(/y;
const BODY_RE = /\s*(?:throws\s[^{}()]*)?\{/y;
const BLOCK_RE = /(?:given|setup|when|then|expect|cleanup|where|filter)\s*:(?!:)/y;
const ABSTRACT_RE = /\babstract\s+(?:(?:public|protected|private|static)\s+)*$/;

function matchAt(re: RegExp, s: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(s);
}

/** The opening quote of a string at `i`: `"`, `'`, their tripled forms, `/` (slashy) or `$/` (dollar slashy). */
function quoteAt(src: string, i: number): string | null {
  const c = src[i]!;
  if (c === '"' || c === "'") return src.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
  const slashy = c === "/" ? c : src.startsWith("$/", i) ? "$/" : null;
  if (!slashy) return null;
  // After an operand on the same line `/` divides.
  const before = src.slice(Math.max(src.lastIndexOf("\n", i), i - 100, 0), i).trimEnd();
  const operand = /(?:[\p{ID_Continue}$)\]}"'/]|\+\+|--)$/u.test(before);
  return operand && !/\b(?:return|in|assert|case)$/.test(before) ? null : slashy;
}

/** Offset after the string opened by `quote` at `i`, or -1 when it isn't closed. */
function stringEnd(src: string, i: number, quote: string): number {
  const close = quote === "$/" ? "/$" : quote;
  const escape = { "/": /\\\//y, "$/": /\$[$/]/y }[quote] ?? /\\[^]/y;
  const oneLine = quote === '"' || quote === "'";
  let j = i + quote.length;
  while (j < src.length) {
    if (src.startsWith(close, j)) return j + close.length;
    if (oneLine && src[j] === "\n") return -1;
    if (matchAt(escape, src, j)) j += 2;
    else if (src.startsWith("${", j) && !quote.startsWith("'")) {
      // The interpolated expression has strings and braces of its own.
      let depth = 0;
      j++;
      do {
        const inner = quoteAt(src, j);
        const end = inner ? stringEnd(src, j, inner) : j + 1;
        if (end < 0) return -1;
        if (src[j] === "{") depth++;
        else if (src[j] === "}") depth--;
        j = end;
      } while (depth > 0 && j < src.length);
    } else j++;
  }
  return -1;
}

/** `src` with comments and string contents blanked, each string between `"`s; offsets and lines are kept. */
function blankStrings(src: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  let out = "";
  while (out.length < src.length) {
    const i = out.length;
    if (src.startsWith("//", i) || src.startsWith("/*", i)) {
      const end = src[i + 1] === "/" ? src.indexOf("\n", i) : src.indexOf("*/", i + 2) + 2;
      out += blank(src.slice(i, end > i ? end : src.length));
      continue;
    }
    const quote = quoteAt(src, i);
    const end = quote ? stringEnd(src, i, quote) : -1;
    if (end >= 0) out += `"${blank(src.slice(i + 1, end - 1))}"`;
    else if (quote?.length === 1 && quote !== "/") {
      // Being typed: it ends with its line.
      const newline = src.indexOf("\n", i);
      out += blank(src.slice(i, newline < 0 ? src.length : newline));
    } else out += quote ? " " : src[i];
  }
  return out;
}

/** Whether a class header (what follows the name) has a superclass, not just a bounded type parameter. */
function hasSuperclass(header: string): boolean {
  let depth = 0;
  return /\bextends\b/.test(
    [...header].filter((c) => (c === "<" ? depth++ : c === ">" ? depth-- : depth) === 0).join(""),
  );
}

/** Offset after the bracket closing the one at `open`, or -1. */
function bracketEnd(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if ("([{".includes(code[i]!)) depth++;
    else if (")]}".includes(code[i]!) && --depth === 0) return i + 1;
  }
  return -1;
}

/** The method name a string literal spells, or null for one with control or Unicode escapes. */
function literalName(literal: string): string | null {
  const quote = /^(?:"""|'''|["'])/.exec(literal)?.[0].length;
  if (!quote) return null;
  const raw = literal.slice(quote, -quote);
  if (raw.includes("\n") || /\\[^"'$]/.test(raw.replaceAll("\\\\", ""))) return null;
  return raw.replace(/\\(.)/g, "$1") || null;
}

/** What an open bracket belongs to: a type's body, a method's, or (neither) anything else. */
interface Scope {
  /** Binary name of the type. */
  type?: string;
  /** The type's target; unset when it can't be run as a specification (abstract, no superclass). */
  suite?: RunTarget;
  /** The method, until one of its blocks shows that it is a feature. */
  method?: { target: RunTarget; suite: RunTarget };
}

export function spockTargets(src: string): RunTarget[] {
  const code = blankStrings(src);
  const pkg = PACKAGE_RE.exec(code)?.[1];
  const out = new Set<RunTarget>();
  const scopes: Scope[] = [];
  let line = 0;
  let counted = 0;

  for (let m = matchAt(TOKEN_RE, code, 0); m; m = TOKEN_RE.exec(code)) {
    const token = m[0];
    const at = m.index;
    let next = at + token.length;
    for (; counted < at; counted++) if (code[counted] === "\n") line++;
    const scope = scopes.at(-1);
    if ("([{".includes(token)) scopes.push({});
    else if (")]}".includes(token)) scopes.pop();
    else if (scope?.method) {
      const before = code.slice(code.lastIndexOf("\n", at) + 1, at);
      if (matchAt(BLOCK_RE, code, at) && /(?:^|[{};])\s*$/.test(before)) {
        out.add(scope.method.suite).add(scope.method.target);
        scope.method = undefined;
      }
    } else if (!scope || scope.type) {
      const type = code[at - 1] === "." ? null : matchAt(TYPE_RE, code, at);
      const suite = scope?.suite;
      if (type) {
        const [, keyword, name, header] = type as unknown as [string, string, string, string];
        const className = scope?.type ? `${scope.type}$${name}` : pkg ? `${pkg}.${name}` : name;
        const runs =
          keyword === "class" && hasSuperclass(header) && !ABSTRACT_RE.test(code.slice(Math.max(0, at - 100), at));
        scopes.push({
          type: className,
          suite: runs ? { line, kind: "suite", name, path: [className], className, spock: true } : undefined,
        });
        next = at + type[0].length;
      } else if (suite && matchAt(PARAMS_RE, code, next)) {
        const params = bracketEnd(code, PARAMS_RE.lastIndex - 1);
        if (params >= 0 && matchAt(BODY_RE, code, params)) {
          const name = token.startsWith('"') ? literalName(src.slice(at, next)) : token;
          const target: RunTarget = {
            ...suite,
            line,
            kind: "test",
            name: `${suite.name}.${name}`,
            path: [...suite.path, name ?? ""],
          };
          scopes.push(name && !FIXTURES.has(name) ? { method: { target, suite } } : {});
          next = BODY_RE.lastIndex;
        }
      }
    }
    TOKEN_RE.lastIndex = next;
  }
  return [...out].sort((a, b) => a.line - b.line);
}

/**
 * A feature's name in the build tool's test filter. Gradle reads what follows the last `.` as the method, and
 * Surefire splits its patterns at `,` and `+` and takes `%regex[…]`: a wildcard stands for those characters.
 */
export function spockFilter(feature: string, build: "gradle" | "maven"): string {
  return build === "gradle" ? feature.replaceAll(".", "*") : feature.replace(/[,+[\]]/g, "?");
}
