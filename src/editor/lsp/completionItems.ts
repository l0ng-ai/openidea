/** Pure mapping from backend completion items to CodeMirror completions. */
import type { Completion } from "@codemirror/autocomplete";
import type { CompletionItem, CompletionKind } from "@/bindings";

/** Completion kind → the design system's symbol badge kind (`ui/icons` `SymbolBadge`). */
const KIND_TO_SYMBOL: Record<CompletionKind, string> = {
  text: "text",
  method: "method",
  function: "function",
  constructor: "constructor",
  field: "field",
  variable: "variable",
  class: "class",
  interface: "interface",
  module: "module",
  property: "property",
  unit: "constant",
  value: "constant",
  enum: "enum",
  keyword: "keyword",
  snippet: "snippet",
  color: "constant",
  file: "file",
  reference: "variable",
  folder: "package",
  enumMember: "constant",
  constant: "constant",
  struct: "struct",
  event: "field",
  operator: "keyword",
  typeParameter: "type",
};

export function completionSymbolKind(kind: CompletionKind | null): string {
  return kind ? KIND_TO_SYMBOL[kind] : "text";
}

/**
 * Maps the declarative fields. `label` is what CodeMirror filters on, so an
 * LSP `filterText` that differs from the label becomes the label and the
 * original label is shown through `displayLabel`.
 */
export function toCmCompletion(item: CompletionItem): Completion {
  const filter = item.filterText && item.filterText !== item.label && !extendsLabel(item) ? item.filterText : null;
  const c: Completion & { distance?: number } = {
    label: filter ?? item.label,
    type: completionSymbolKind(item.kind),
  };
  if (filter) c.displayLabel = item.label;
  const suffix = signatureSuffix(item);
  if (suffix) c.detail = suffix;
  if (item.sortText) c.sortText = item.sortText;
  // How far the declaration is, for the relevance order (nearest first).
  if (item.distance != null) c.distance = item.distance;
  if (item.preselect) c.boost = 99;
  else if (item.deprecated) c.boost = -20;
  if (item.commitCharacters.length) c.commitCharacters = item.commitCharacters;
  return c;
}

/**
 * A `filterText` that is the label plus what the item inserts after it (jdtls
 * `String(${0})`, `List<>()`): typing a word never reaches that part, and
 * matching on it would rank the exact `String` like `StringBuilder`.
 */
function extendsLabel(item: CompletionItem): boolean {
  const rest = item.filterText!.slice(item.label.length);
  return item.filterText!.startsWith(item.label) && /^[^\p{L}\p{N}_$]/u.test(rest);
}

type SeenEntry = { item: CompletionItem; key?: string };

function fullDuplicateKey(it: CompletionItem): string {
  return JSON.stringify([
    it.server,
    it.label,
    it.labelDetail,
    it.labelDescription,
    it.detail,
    it.kind,
    it.insertText,
    it.additionalEdits,
  ]);
}

/**
 * Cheap bucket key for `fullDuplicateKey`: scalars joined by a separator, and
 * `additionalEdits` bucketed by length. Null and undefined share a token, as
 * they both serialize to `null` in the full key. Collisions are fine — only a
 * matching full key within the bucket counts as a duplicate.
 */
function cheapDuplicateKey(it: CompletionItem): string {
  const edits = it.additionalEdits;
  const editsBucket = edits == null ? "n" : String(edits.length);
  return [
    it.server ?? "n",
    it.label ?? "n",
    it.labelDetail ?? "n",
    it.labelDescription ?? "n",
    it.detail ?? "n",
    it.kind ?? "n",
    it.insertText ?? "n",
    editsBucket,
  ].join("\u0000");
}

/**
 * Items that look and insert the same, listed once. kotlin-language-server
 * repeats a class once per classpath entry declaring it (`String()` ×3);
 * these all have their own `apply` (see `makeCompletion`), so CodeMirror
 * wouldn't merge them.
 */
export function withoutDuplicates(items: readonly CompletionItem[]): CompletionItem[] {
  const seen = new Map<string, SeenEntry[]>();
  const kept: CompletionItem[] = [];
  for (const it of items) {
    const bucketKey = cheapDuplicateKey(it);
    const bucket = seen.get(bucketKey);
    if (!bucket) {
      seen.set(bucketKey, [{ item: it }]);
      kept.push(it);
      continue;
    }
    const key = fullDuplicateKey(it);
    let duplicate = false;
    for (const entry of bucket) {
      if (entry.key === undefined) entry.key = fullDuplicateKey(entry.item);
      if (entry.key === key) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;
    bucket.push({ item: it, key });
    kept.push(it);
  }
  return kept;
}

const IMPORT_SOURCE = [
  /^\s*from\s+([\w.]+)\s+import\b/m, // Python
  /^\s*import\s+(?:static\s+)?([\w.]+?)\.\w+;?\s*$/m, // Java, Kotlin
  /^\s*use\s+([\w:]+)::/m, // Rust
  /\bfrom\s+["']([^"']+)["']/, // JS / TS
];

/**
 * Where an auto-import item comes from (`collections`, `java.util`): the
 * module its import edit names. Servers like pyright put it nowhere else, so
 * same-named items (`OrderedDict` from typing / collections) look identical.
 */
export function importSource(item: Pick<CompletionItem, "additionalEdits">): string | null {
  for (const e of item.additionalEdits) {
    for (const re of IMPORT_SOURCE) {
      const m = re.exec(e.new_text);
      if (m) return m[1]!;
    }
  }
  return null;
}

type LabelPresentation = Partial<Pick<CompletionItem, "label" | "labelDetail" | "labelDescription" | "kind">>;

/** rust-analyzer's note of the import an item brings (`(use std::time::Duration)`), before the item is resolved. */
const RUST_IMPORT = /\s*\(use ([^\s,()]+)[^()]*\)/;

/** The module of that import, or the whole path when it names something else (the trait of a method). */
function rustImportSource(item: LabelPresentation): string | null {
  const path = item.labelDetail?.match(RUST_IMPORT)?.[1];
  if (!path) return null;
  const at = path.lastIndexOf("::");
  return at > 0 && path.slice(at + 2) === bareName(item.label) ? path.slice(0, at) : path;
}

const bareName = (label: string | undefined) => label?.replace(/[(<!].*$/s, "");

/** End of a balanced parameter or type-parameter list, including nested parentheses and brackets. */
function listEnd(text: string, start: number): number | null {
  const close = ({ "(": ")", "[": "]", "<": ">" } as Record<string, string>)[text[start]!];
  if (!close) return null;
  let depth = 1;
  let quote: string | null = null;
  for (let i = start + 1; i < text.length; i++) {
    if (quote) {
      if (text[i] === "\\" && quote !== "`") i++;
      else if (text[i] === quote) quote = null;
      continue;
    }
    // A Rust lifetime is not a quoted literal.
    if (text[i] === "'" && !/^'(?:\\.|[^'\\])*'(?![\p{L}\p{N}_])/u.test(text.slice(i))) continue;
    if (text[i] === '"' || text[i] === "'" || text[i] === "`") {
      quote = text[i]!;
      continue;
    }
    if (text[i] === text[start]) depth++;
    else if (text[i] === close && !(close === ">" && text[i - 1] === "=") && --depth === 0) return i + 1;
  }
  return null;
}

/** Only parameter suffixes belong beside the name; fields can have tuple or function types. */
function signatureSuffix(item: LabelPresentation): string | null {
  const suffix = item.labelDetail?.replace(RUST_IMPORT, "");
  const callable = !item.kind || ["method", "function", "constructor"].includes(item.kind);
  if (!callable || !suffix) return null;
  let start = suffix.length - suffix.trimStart().length;
  if (suffix[start] === "<" || suffix[start] === "[") {
    const end = listEnd(suffix, start);
    if (end === null) return null;
    start = end;
  }
  if (suffix[start] !== "(") return null;
  return suffix.slice(0, listEnd(suffix, start) ?? suffix.length);
}

/**
 * Text of the right-aligned type column: the label description (`void`, `String`), else the
 * non-signature label detail or detail, with the import source when it lacks one.
 * A repeated `func` signature contributes only its result after the parameter suffix.
 * JDT.LS sends the whole signature as `detail`
 * (`PrintStream.print(Object obj) : void`), which would repeat the name and parameters already
 * shown next to the label; the documentation panel still shows it. rust-analyzer describes a type
 * by its own name (`HashMap<K, V>`), which says less than the module it would be imported from.
 */
export function typeColumnText(
  item: Pick<CompletionItem, "detail" | "additionalEdits"> & LabelPresentation,
): string | null {
  const rustSource = rustImportSource(item);
  if (rustSource && bareName(item.labelDescription?.trim()) === bareName(item.label)) return rustSource;
  const suffix = signatureSuffix(item);
  const labelType = suffix ? null : item.labelDetail?.replace(RUST_IMPORT, "").trim();
  const result = suffix && item.labelDetail?.slice(suffix.length).trim();
  const repeated = item.detail
    ?.match(/^func\s*(.*)$/s)?.[1]
    ?.replace(/\s+/g, " ")
    .trim();
  const returnType = result && repeated === item.labelDetail?.replace(/\s+/g, " ").trim() ? result : null;
  const detail =
    (item.labelDescription?.trim() || labelType || returnType || item.detail)?.replace(/\s+/g, " ") || null;
  const source = rustSource ?? importSource(item);
  if (!source || detail?.includes(source)) return detail;
  return !detail || /^auto[- ]?import$/i.test(detail) ? source : `${detail} (${source})`;
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}_$]/u;

/** End of the identifier starting at `pos` in `line` (for ⇥ Replace without a server range). */
export function identifierEnd(text: string, pos: number): number {
  let i = pos;
  for (const char of text.slice(pos)) {
    if (!WORD_CHAR.test(char)) break;
    i += char.length;
  }
  return i;
}

/**
 * Languages whose completion opens on the characters `triggerCharacter` names itself, as in the IDE people
 * know for them. Their servers declare more (rust-analyzer a single `:`, pyright `[`, clangd `<`), which
 * would open the list in the middle of ordinary typing.
 */
const OWN_TRIGGERS = new Set(
  (
    "c cpp objective-c objective-cpp csharp fsharp razor java kotlin scala groovy gsp jsp go gohtml rust python ruby erb php blade twig " +
    "javascript javascriptreact typescript typescriptreact vue svelte astro html css scss less sass xml " +
    "json jsonc yaml toml properties sql swift dart markdown mdx"
  ).split(" "),
);

/** Whether completion also opens on characters a language server or completion plugin declares. */
export const followsDeclaredTriggers = (language: string | undefined) => !OWN_TRIGGERS.has(language ?? "");

/** Completion trigger character for the text just before the caret, if any. */
export function triggerCharacter(
  before: string,
  language?: string,
  declaredTriggers: readonly string[] = [],
): string | null {
  const last = before.slice(-1);
  if (last === ".") return before.slice(-2) === ".." ? null : ".";
  if (last === ":")
    return before.slice(-2) === "::" ||
      (language === "xml" && /(?:^|\s)android:$/.test(before)) ||
      declaredTriggers.includes(":")
      ? ":"
      : null;
  // Android resource XML: the enum, flag and boolean values of an `android:` attribute.
  if (last === '"' || last === "|")
    if (language === "xml" && /(?:^|\s)android:\w+="(?:\w+\|)*$/.test(before)) return last;
  if (last === ">") return before.slice(-2) === "->" ? ">" : null;
  if (last === "@") return "@";
  // Android resource XML: `@string/` lists the strings, though `/` is no word character.
  if (last === "/") return language === "xml" && /["'>]@[\w.:]+\/$/.test(before) ? "/" : null;
  // In Java, `(` right after an annotation name asks the server for its attributes, like IDEA;
  // a method call's `(` does not open the popup.
  if (last === "(") return language === "java" && /@[\w$.]+\s*\($/.test(before) ? "(" : null;
  // IDEA opens the class lookup when `new ` is typed in Java.
  if (last === " ") return language === "java" && /(?:^|[^\w$.])new $/.test(before) ? " " : null;
  // A character a language server or completion plugin declares (Lua's `:`, XIDL's `"` and the
  // like), when it is not part of an identifier.
  if (last && !WORD_CHAR.test(last) && declaredTriggers.includes(last)) return last;
  return null;
}
