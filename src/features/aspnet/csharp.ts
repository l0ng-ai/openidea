/**
 * Just enough of C# for the methods of a controller: where each one starts (its attributes and
 * doc comment) and ends (its block or expression body), so the caret is in a method only
 * between those, and which of them are actions.
 */

export interface CSharpMethod {
  name: string;
  /** The action it answers to (its `[ActionName]`, or its name without `Async`); null when it isn't one. */
  action: string | null;
  /** The action it is instead with `SuppressAsyncSuffixInActionNames` off: its name with `Async`. */
  asyncAction: string | null;
  /** From its first attribute or doc comment line to the end of its body. */
  from: number;
  to: number;
  /** 0-based line and column of its name. */
  line: number;
  col: number;
}

/** After a string literal starting at `i` (`"…"`, `@"…"`, `$"…{…}…"`, `"""…"""`, any prefixes). */
function stringEnd(text: string, i: number): number {
  let j = i;
  let dollars = 0;
  let verbatim = false;
  for (; text[j] === "$" || text[j] === "@"; j++) {
    if (text[j] === "$") dollars++;
    else verbatim = true;
  }
  let quotes = 0;
  while (text[j + quotes] === '"') quotes++;
  if (quotes >= 3) {
    const end = text.indexOf('"'.repeat(quotes), j + quotes);
    return end < 0 ? text.length : end + quotes;
  }
  // `""` is an empty string, not an escaped quote, right after the opening quote.
  if (quotes === 2) return j + 2;
  for (j++; j < text.length; j++) {
    const c = text[j];
    if (c === "\\" && !verbatim) j++;
    else if (c === '"') {
      if (!verbatim || text[j + 1] !== '"') return j + 1;
      j++;
    } else if (c === "\n" && !verbatim) return j;
    else if (c === "{" && dollars) {
      if (text[j + 1] === "{") j++;
      else j = holeEnd(text, j + 1) - 1;
    }
  }
  return text.length;
}

/** After the `}` closing an interpolation hole whose code starts at `i`. */
function holeEnd(text: string, i: number): number {
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === '"' || ((c === "$" || c === "@") && /^[$@]+"/.test(text.slice(j, j + 4)))) j = stringEnd(text, j) - 1;
    else if (c === "{") depth++;
    else if (c === "}" && depth-- === 0) return j + 1;
  }
  return text.length;
}

/** `text` with comments, strings and characters blanked (newlines kept): what's left is code. */
export function codeOnly(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    const next = text[i + 1];
    let end = i + 1;
    if (c === "/" && next === "/") {
      end = text.indexOf("\n", i);
      if (end < 0) end = text.length;
    } else if (c === "/" && next === "*") {
      end = text.indexOf("*/", i + 2);
      end = end < 0 ? text.length : end + 2;
    } else if (c === '"' || ((c === "$" || c === "@") && /^[$@]+"/.test(text.slice(i, i + 4)))) {
      end = stringEnd(text, i);
    } else if (c === "'") {
      const m = /^'(?:\\.[^'\n]*|[^'\\\n])'/.exec(text.slice(i, i + 12));
      if (m) end = i + m[0].length;
      else {
        i++;
        continue;
      }
    } else {
      i++;
      continue;
    }
    blank(i, end);
    i = end;
  }
  return out.join("");
}

/** The index after the bracket matching the one at `open` in `code`, or the end. */
function closing(code: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < code.length; i++) {
    const c = code[i]!;
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return i + 1;
    }
  }
  return code.length;
}

const MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "static",
  "virtual",
  "override",
  "async",
  "new",
  "sealed",
  "abstract",
  "extern",
  "unsafe",
  "partial",
  "readonly",
]);
/** Words before `name(` that make a statement or expression of it, not a declaration. */
const NOT_TYPES = new Set([
  "return",
  "await",
  "throw",
  "yield",
  "else",
  "case",
  "goto",
  "in",
  "is",
  "as",
  "out",
  "ref",
]);
const NOT_NAMES = new Set([
  "if",
  "for",
  "foreach",
  "while",
  "switch",
  "catch",
  "using",
  "lock",
  "fixed",
  "nameof",
  "typeof",
  "sizeof",
  "default",
  "when",
]);
/** `[attributes] modifiers Type Name<T>(`: a method's declaration up to its parameters. */
const DECLARATION =
  /^[ \t]*(?:\[[^\n]*?\][ \t]*)*((?:[A-Za-z]+\s+)*?)([\w<>[\],.?]+(?:\s*<[^()]*>)?)\s+([A-Za-z_]\w*)\s*(?:<[^()]*>)?\s*\(/;
const TYPE_DECLARATION = /\b(?:class|record|struct|interface)\s+([A-Za-z_]\w*)/;
const ACTION_NAME = /\[\s*ActionName\s*\(\s*"([^"]+)"/;
const NON_ACTION = /\[\s*NonAction\b/;

/** The methods of the types in `text`, in order. */
export function csharpMethods(text: string): CSharpMethod[] {
  const code = codeOnly(text);
  const lines = text.split("\n");
  const codeLines = code.split("\n");
  // The brace depth at the start of each line, and the depth of each type's members.
  const depths: number[] = [];
  const memberDepths = new Set<number>();
  const typeNames = new Set<string>();
  let depth = 0;
  let typeOpening = false;
  for (const line of codeLines) {
    depths.push(depth);
    const type = TYPE_DECLARATION.exec(line);
    if (type) {
      typeOpening = true;
      typeNames.add(type[1]!);
    }
    for (const c of line) {
      if (c === "{") {
        depth++;
        if (typeOpening) memberDepths.add(depth);
        typeOpening = false;
      } else if (c === "}") depth--;
    }
    if (typeOpening && line.includes(";")) typeOpening = false;
  }
  const lineStarts: number[] = [0];
  for (const line of lines) lineStarts.push(lineStarts[lineStarts.length - 1]! + line.length + 1);
  const out: CSharpMethod[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!memberDepths.has(depths[i]!)) continue;
    const m = DECLARATION.exec(codeLines[i]!);
    if (!m) continue;
    const words = m[1]!.split(/\s+/).filter(Boolean);
    const [type, name] = [m[2]!, m[3]!];
    // Not a constructor (`public HomeController(`), a call statement or a control keyword.
    if (!words.every((w) => MODIFIERS.has(w)) || MODIFIERS.has(type) || NOT_TYPES.has(type) || NOT_NAMES.has(name))
      continue;
    // From the attributes and doc comment above it…
    let first = i;
    while (first > 0 && /^\s*(?:\[|\/\/\/)/.test(lines[first - 1]!)) first--;
    // …to the end of its body: a block, an expression (`=> …;`), or none (`;`).
    const open = lineStarts[i]! + m[0].length - 1;
    let end = closing(code, open);
    const rest = /^[^{;=]*(?:=>|\{|;)/.exec(code.slice(end));
    if (rest?.[0].endsWith("{")) end = closing(code, end + rest[0].length - 1);
    else if (rest?.[0].endsWith("=>")) {
      for (end += rest[0].length; end < code.length && code[end] !== ";"; end++) {
        if ("({[".includes(code[end]!)) end = closing(code, end) - 1;
      }
      end++;
    } else if (rest) end += rest[0].length;
    const attributes = [...lines.slice(first, i), lines[i]!.slice(0, m[0].length)].join("\n");
    const isAction =
      words.includes("public") &&
      !words.includes("static") &&
      !words.includes("abstract") &&
      !typeNames.has(name) &&
      !NON_ACTION.test(attributes);
    const actionName = ACTION_NAME.exec(attributes)?.[1];
    out.push({
      name,
      action: isAction ? (actionName ?? name.replace(/(.)Async$/, "$1")) : null,
      asyncAction: isAction && !actionName && /.Async$/.test(name) ? name : null,
      from: lineStarts[first]!,
      to: Math.min(end, text.length),
      line: i,
      col: m[0].search(new RegExp(`\\b${name}\\s*(?:<[^()]*>)?\\s*\\($`)),
    });
    // Its body's lines hold no other member.
    while (i + 1 < lines.length && lineStarts[i + 1]! < end) i++;
  }
  return out;
}
