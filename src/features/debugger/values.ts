/** Presentation helpers for debugger values. */

export type ValueKind = "number" | "string" | "keyword" | "object" | "plain";

const KEYWORDS = new Set([
  "null",
  "nil",
  "None",
  "undefined",
  "true",
  "false",
  "True",
  "False",
  "NaN",
  "Infinity",
  "-Infinity",
  "nullptr",
  "<nil>",
]);

const NUMBER = /^[-+]?(?:0x[\da-f]+|0b[01]+|0o[0-7]+|(?:\d[\d_]*\.?[\d_]*|\.\d+)(?:e[-+]?\d+)?)(?:[a-z]\w*)?$/i;

/** Classifies a value string for colouring: numbers, strings, keywords (null/true…), objects (`{…}`, `[…]`). */
export function classifyValue(value: string, typeName?: string | null): ValueKind {
  const v = value.trim();
  if (!v) return "plain";
  if (KEYWORDS.has(v)) return "keyword";
  if (/^(['"`]).*\1$/s.test(v) || (/^[bru]?['"]/.test(v) && /['"]$/.test(v))) return "string";
  if (NUMBER.test(v)) return "number";
  if (/^[{[(]/.test(v) || /^[\w$.:<>]+\s*[{(@]/.test(v) || /^<.*>$/.test(v)) return "object";
  const t = typeName?.toLowerCase() ?? "";
  if (/\b(str|string|char|&str)\b/.test(t)) return "string";
  return "plain";
}

/** The value on one line: a multi-line rendering (a pandas Series, a pretty-printed object) joined with spaces. */
export function oneLine(value: string): string {
  return value.replace(/\s*\n\s*/g, " ");
}

/** Single-line, length-limited value for inline display. */
export function inlineValue(value: string, max = 60): string {
  const flat = oneLine(value);
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

/**
 * Identifier occurrences in a line, keeping UTF-16 offsets after masking quoted literals.
 * `quotes` tells whether the quote at an offset can open a literal (not the one of `'static` or `don't`).
 */
export function identifierOccurrences(
  text: string,
  quotes: (offset: number) => boolean = () => true,
): { name: string; offset: number }[] {
  // Skip string literal contents roughly so `"total"` doesn't count.
  const literal = /(["'`])(?:\\.|(?!\1).)*\1/y;
  let code = "";
  for (const { index } of text.matchAll(/["'`]/g)) {
    if (index < code.length || !quotes(index)) continue;
    literal.lastIndex = index;
    const m = literal.exec(text);
    if (m) code += text.slice(code.length, index) + " ".repeat(m[0].length);
  }
  code += text.slice(code.length);
  return [...code.matchAll(/[\p{L}_$][\p{L}\p{M}\p{N}_$]*/gu)].map((m) => ({ name: m[0], offset: m.index }));
}

/** Identifiers in a line of code (for matching inline values). */
export function identifiersIn(text: string): string[] {
  return [...new Set(identifierOccurrences(text).map((m) => m.name))];
}

const INDEX = /^\[?\d+\]?$/;

/**
 * Data Views › "Sort values alphabetically": children by name (numbers in
 * names compared numerically). Array / list elements keep their index order.
 */
export function sortVariables<T extends { name: string }>(vars: readonly T[]): T[] {
  if (vars.every((v) => INDEX.test(v.name))) return [...vars];
  return [...vars].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

const NULL_VALUE = /^(?:null|nil|nullptr|<nil>|<null>)$/;
const ZERO_POINTER = /^0x0+$/;
// `Order *`, `Order *const`, `void (*)(int)`.
const POINTER_TYPE = /\*(?:\s*(?:const|volatile|restrict|__restrict))*\s*$|\(\*\)\s*\(/;
// A type whose number-named children are keys: `dict`, `HashMap`, `Dictionary<int, string>`, `Object`.
const KEYED_TYPE = /(?:dict|dictionary|map|hash|object)$/i;
const BRACKETED_INDEX = /^\[\d+(?:,\s*\d+)*\]$/;

interface ElementNode {
  name: string;
  value: string;
  typeName: string | null;
  /** Type of the object that holds the row. */
  ownerType: string | null;
}

/** Tells elements of a `type` value from entries of a map, whose number keys some debuggers show like indexes. */
function elementTest(type: string | null, rows: readonly ElementNode[]): (name: string) => boolean {
  const t = type?.trim().replace(/^[*&]+/, "") ?? "";
  // `MoreItemsRange`: debugpy's group of a list's items from 100 on.
  const array = !t.startsWith("map[") && /^\[|\]$|^(?:Array|MoreItemsRange)$/.test(t);
  if (!array && (t.startsWith("map[") || KEYED_TYPE.test(t.replace(/<.*/s, "").trim()))) return () => false;
  // Without brackets, a list's rows count from 0; other numbers are the keys of a map type not known here.
  const counted = array || (!!t && rows.filter((n) => /^\d+$/.test(n.name)).every((n, i) => Number(n.name) === i));
  return (name) => BRACKETED_INDEX.test(name) || (counted && /^\d+$/.test(name));
}

/** `error(*main.MyErr)`: a Go interface with a value in it, which isn't nil even if the value is a nil pointer. */
function isFilledInterface(type: string): boolean {
  if (!type.endsWith(")")) return false;
  let open = type.length - 1;
  for (let depth = 1; depth > 0 && open > 0;) {
    open--;
    if (type[open] === ")") depth++;
    else if (type[open] === "(") depth--;
  }
  // Not the parameters or the results of a function type.
  return !/(?:^|\W)func$|\s$|^$/.test(type.slice(0, open));
}

const withoutPackagePaths = (type: string) => type.replace(/(?:[\w.%@~-]+\/)+/g, "");

function isNull({ value, typeName }: ElementNode): boolean {
  if (NULL_VALUE.test(value)) return true;
  if (!typeName) return false;
  if (value === "None") return typeName === "NoneType";
  if (ZERO_POINTER.test(value)) return POINTER_TYPE.test(typeName);
  // Delve puts the type first, with its package path cut short: `*order.Order nil`.
  return (
    value.endsWith(" nil") &&
    !isFilledInterface(typeName) &&
    withoutPackagePaths(value.slice(0, -4)) === withoutPackagePaths(typeName)
  );
}

/** Data Views › "Hide null elements in arrays and collections": the rows of one object without them. */
export function withoutNullElements<T extends ElementNode>(rows: readonly T[]): T[] {
  const isElement = elementTest(rows[0]?.ownerType ?? null, rows);
  return rows.filter((n) => !(isElement(n.name) && isNull(n)));
}

/** How a variable's type and value read in the Variables view: the braced label before the value, then the value. */
export interface ShownValue {
  label: string | null;
  text: string;
  /** A map entry: the row shows `key -> value` alone, without its index. */
  entry?: true;
}

// `HashMap@10 size=1`, `String[0]@9`: a JVM object as the Java debugger writes it (type, then the object id).
const JVM_OBJECT = /^([A-Za-z_$][\w$.]*(?:\[\d*\])*)@(\d+)(?:\s+(.*))?$/s;
// A map entry's key, at the start of `"a":"b"` or `1:"b"`.
const ENTRY_KEY = /^("(?:[^"\\]|\\.)*"|[^:"]+?):(.*)$/s;
const JVM_PRIMITIVES = new Set(["boolean", "byte", "char", "short", "int", "long", "float", "double", "void"]);

const simpleType = (t: string) => t.replace(/\[\d*\]/g, "[]").replace(/^.*\./, "");

/** Parsed identity of a JVM object value (`Order@1234`, `HashMap@10 size=1`, `String[0]@9`). */
export interface JvmObjectIdentity {
  /** Simple runtime type with array length if present (`Order`, `String[0]`, `HashMap$Node`). */
  head: string;
  /** Unique numeric object id from JDI (`ObjectReference.uniqueID()`). */
  id: string;
  /** Optional summary text after `@id` (`size=1`, `"Order(1)"`, `"a":"b"`). */
  rest: string;
}

/**
 * Extracts a JVM object's identity from an adapter value string, or `null` for primitives, `null`,
 * quoted strings without an object id, and non-JVM values.
 *
 * With `allowTypeMismatch`, accepts values whose declared `typeName` is a supertype/interface or
 * absent (e.g. `evaluate` responses in a JVM session), while still rejecting primitives and
 * unquoted strings typed as `String`.
 */
export function parseJvmObject(
  value: string,
  typeName: string | null | undefined,
  { allowTypeMismatch = false } = {},
): JvmObjectIdentity | null {
  const trimmedType = typeName?.trim() ?? "";
  if (trimmedType && JVM_PRIMITIVES.has(trimmedType)) return null;
  const object = JVM_OBJECT.exec(value);
  if (!object) return null;
  const [, rawHead, id, rest = ""] = object;
  const head = rawHead!.replace(/^.*\./, "");
  if (trimmedType) {
    const simpleHead = simpleType(rawHead!);
    const simpleDeclared = simpleType(trimmedType);
    if (simpleDeclared === "String") {
      if (simpleHead !== "String") return null;
    } else if (simpleHead !== simpleDeclared && !allowTypeMismatch) {
      return null;
    }
  } else if (!allowTypeMismatch) {
    return null;
  }
  return { head, id: id!, rest };
}

/** Unique JVM object id (`"1234"` from `Order@1234`), or `null` if the value has none. */
export function jvmObjectId(value: string, typeName?: string | null, jvmSession = false): string | null {
  return parseJvmObject(value, typeName, { allowTypeMismatch: jvmSession })?.id ?? null;
}

/**
 * JVM objects read as `{HashMap@10} size = 1` and a map entry as `"a" -> "b"`; strings show without
 * a type. Values in other forms keep the adapter's text under `{type}`.
 */
export function shownValue(value: string, typeName: string | null | undefined): ShownValue {
  const plain = { label: typeName ? `{${typeName}}` : null, text: value };
  if (!typeName) return plain;
  if (typeName === "String" && /^".*"$/s.test(value)) return { label: null, text: value };
  const object = parseJvmObject(value, typeName);
  if (!object) return plain;
  const { head, id, rest } = object;
  const entry = /(?:^|\$)\w*(?:Entry|Node)$/.test(typeName) ? ENTRY_KEY.exec(rest) : null;
  if (entry) return { label: null, text: `${entry[1]!.trim()} -> ${entry[2]!.trim()}`, entry: true };
  const text = rest.replace(/\b(size|length)=(\d+)/g, "$1 = $2") || (/\[0\]/.test(head) ? "[]" : "");
  return { label: `{${head}@${id}}`, text };
}

/**
 * Entries in a complete Python container repr: debugpy renders `{dict}`, while PyCharm labels
 * the type with its size (`{dict: 12}`, `{list: 2}`). A truncated repr (`...`, unclosed
 * literals) has no reliable size and gives null.
 */
export function pythonCollectionSize(value: string, typeName: string | null | undefined): number | null {
  const type = typeName?.toLowerCase();
  if (type === "set" && value.trim() === "set()") return 0;
  const bracket = type === "dict" || type === "set" ? "{}" : type === "list" ? "[]" : type === "tuple" ? "()" : null;
  if (!bracket) return null;
  const text = value.trim();
  if (text.length < 2 || text[0] !== bracket[0] || text[text.length - 1] !== bracket[1]) return null;
  const dict = type === "dict";
  let depth = 0;
  let quote = "";
  let escaped = false;
  let entries = 0;
  let expectItem = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === '"') {
      if (depth === 1 && !dict && expectItem) {
        entries++;
        expectItem = false;
      }
      quote = c;
      continue;
    }
    if (c === "[" || c === "(" || c === "{") {
      if (depth === 1 && !dict && expectItem) {
        entries++;
        expectItem = false;
      }
      depth++;
      continue;
    }
    if (c === "]" || c === ")" || c === "}") {
      depth--;
      if (depth < 0) return null;
      continue;
    }
    if (depth !== 1) continue;
    if ((c === "." && text.startsWith("...", i)) || c === "…") return null;
    if (dict) {
      if (c === ":") entries++;
    } else if (c === ",") {
      expectItem = true;
    } else if (!/\s/.test(c) && expectItem) {
      entries++;
      expectItem = false;
    }
  }
  if (quote || depth !== 0) return null;
  return entries;
}
