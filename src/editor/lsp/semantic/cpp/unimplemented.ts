/**
 * C / C++: the "Function declared but never defined" inspection. A function declared without a body
 * (in a header, a namespace or a class) that clangd finds no definition for is reported as an unused
 * weak warning (greyed out, with the message on hover), with two fixes: Create Definition (an empty
 * definition in the header's source file) and Implement Inline (the declaration gets a body).
 *
 * clangd's go to definition answers a prototype with its definition when its index knows one, else
 * with the declaration itself, so a prototype whose only target is itself has no definition. Nothing
 * is decided while clangd is indexing (a definition in a file not indexed yet would look missing),
 * and results are cached per document text.
 */
import { EditorSelection, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { indentUnit } from "@codemirror/language";
import {
  attachDocument,
  intentionsChanged,
  isLibrarySource,
  openCodeLocation,
  type ContributedIntention,
} from "@/editor/api";
import { switchHeaderSource } from "@/editor/navigation/headerSource";
import { tx } from "@/platform/i18n";
import { samePath } from "@/platform/project";
import {
  CPP_UNIMPLEMENTED_INSPECTION,
  CPP_UNIMPLEMENTED_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { call, commands, nextRequestId, type Diagnostic, type Location, type RequestId } from "@/platform/ipc";
import { onServerSettled, serverBusy } from "../../availability";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { showHint } from "../../hint";
import { debounce, docOf, lspRequest } from "../../lsp";
import { offsetToPos } from "../../positions";
import { registerLanguageSemantics } from "../languages";
import { maskCode } from "./scan";

/** A function declaration without a body. Offsets are in the text it was read from. */
export interface Prototype {
  name: string;
  /** The name. */
  from: number;
  to: number;
  /** The declaration, from its first word to its `;` (`declTo` is the `;`). */
  declFrom: number;
  declTo: number;
  /** Its parameter list's `(` and `)`. */
  open: number;
  close: number;
  /** Names of the namespaces and classes around it, outermost first (`["net", "Bluetooth"]`). */
  scopes: string[];
  /** Declared in a class (a member function). */
  member: boolean;
  /** A template, or in a class template: its definition can't simply be written elsewhere. */
  templated: boolean;
}

type Scope = {
  kind: "namespace" | "record" | "other";
  name: string;
  signals: boolean;
  templated: boolean;
  /** Where the statement starts when it is a `typedef struct { … } Name;`, which goes on after the `}`. */
  typedefAt?: number;
};

const SKIP_START =
  /^(typedef|using|friend|return|static_assert|namespace|extern\s+template|template\s+(class|struct)\b)/;
/** Words before a declaration's return type that are not one. */
const SPECIFIERS =
  /\b(explicit|virtual|static|inline|constexpr|consteval|extern|friend|Q_INVOKABLE|Q_SCRIPTABLE|Q_SLOT)\b|\[\[[^\]]*\]\]|template\s*<[^>]*>/g;
/**
 * One token of what may follow a declaration's parameters: whitespace, a cv / ref qualifier,
 * noexcept, override, a trailing return type, an attribute, or a macro. Longest first, so `&&`
 * wins over `&` and a macro keeps its argument list. Sticky: matched one token at a time by
 * `isTail`, never repeated inside a single regex (a `(?:…)*` over these alternatives backtracks
 * exponentially on a long tail, e.g. a chain of `Q_PROPERTY(…)` macros without `;`).
 */
const TAIL_TOKEN =
  /\s+|noexcept\b(?:\s*\([^)]*\))?|throw\s*\([^)]*\)|\[\[[^\]]*\]\]|->[^=]+|[A-Z_][A-Z0-9_]*\b(?:\s*\([^)]*\))?|const\b|volatile\b|&&|&|override\b|final\b/y;

/** Whether `s` is only a declaration's tail (see TAIL_TOKEN). Linear in the length of `s`. */
function isTail(s: string): boolean {
  TAIL_TOKEN.lastIndex = 0;
  while (TAIL_TOKEN.lastIndex < s.length) {
    if (!TAIL_TOKEN.test(s)) return false;
  }
  return true;
}

/** Builtin type names that make a parameter on their own (`void f(int);`). */
const BUILTIN =
  /^(void|bool|char\w*|wchar_t|short|int|long|float|double|signed|unsigned|auto|size_t|ssize_t|ptrdiff_t|u?int\d+_t|uint|ulong|ushort|uchar|qu?int\d*|qreal|qsizetype)$/;

/**
 * Whether `p` reads as a parameter (`int x`, `const QString &`, `QString`, `int x = 0`) and not as an
 * argument of a variable's initializer (`Logger logger(kName);`, `font(QStringLiteral("x"))`): a
 * literal, a call, or a lone name that is not a type (lower case, or an upper-case constant).
 */
function isParameter(p: string): boolean {
  const decl = p.replace(/=[^]*$/, "").trim();
  if (!decl) return p.trim() === "";
  if (/^(-?\d|"|'|true\b|false\b|nullptr\b)/.test(decl) || /^[\w:]+\(/.test(decl)) return false;
  if (/^[A-Za-z_][\w:]*$/.test(decl))
    return BUILTIN.test(decl) || /^std::\w+$/.test(decl) || /^(?:\w+::)*[A-Z]\w*[a-z]\w*$/.test(decl);
  return true;
}

function scopeOf(header: string, parent: Scope | undefined): Scope {
  const other: Scope = { kind: "other", name: "", signals: false, templated: false };
  if (parent?.kind === "other") return other;
  const h = header.replace(/\s+/g, " ").trim();
  if (/^extern\s*"/.test(h)) return { ...other, kind: "namespace" };
  if (/(^|\s)namespace\b/.test(h))
    return { ...other, kind: "namespace", name: /namespace\s+([\w:]+)/.exec(h)?.[1] ?? "" };
  // The last `class` keyword: `template <class T> class Box` declares `Box`. An upper-case word is a
  // macro (`class API Box`) only in front of a name: `class URL : Base` declares `URL`.
  const record =
    /^.*\b(class|struct|union)\b\s*(?:\[\[[^\]]*\]\]\s*)*(?:[A-Z_][A-Z0-9_]*\s+(?!final\b)(?=\w))?(\w*)[^(){};=]*$/.exec(
      h,
    );
  if (record && !/\benum\b/.test(h))
    return { kind: "record", name: record[2] ?? "", signals: false, templated: /\btemplate\s*</.test(h) };
  return other;
}

/** `s` split at its top-level commas (not those in `<…>`, `(…)`, `[…]` or `{…}`). */
function splitTopLevel(s: string): string[] {
  return topLevelParts(s, 0, s.length).map(([from, to]) => s.slice(from, to));
}

/** Index of the `)` closing the `(` at `open`, or -1. */
function closing(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** First `(` of `s` outside template arguments and brackets, or -1. */
function firstParen(s: string): number {
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === "(" && angle === 0) return i;
  }
  return -1;
}

/** Names of the namespaces and classes in `stack`, outermost first. */
const scopePath = (stack: readonly Scope[]) => stack.filter((s) => s.kind !== "other" && s.name).map((s) => s.name);

/** The prototype a statement (`masked[start, end)`, `end` its `;`) declares, if it is one. */
function prototype(masked: string, start: number, end: number, stack: readonly Scope[]): Prototype | null {
  const scope = stack.at(-1);
  const stmt = masked.slice(start, end);
  const lead = stmt.length - stmt.trimStart().length;
  const body = stmt.trim();
  if (!body || SKIP_START.test(body) || (scope?.kind === "record" && scope.signals)) return null;
  const open = firstParen(body);
  if (open < 0) return null;
  const close = closing(body, open);
  if (close < 0) return null;
  const tail = body.slice(close + 1);
  // Pure virtual, defaulted, deleted, or a variable initialized with a call.
  if (tail.includes("=") || !isTail(tail)) return null;
  const head = body.slice(0, open);
  const name = /(~?[A-Za-z_]\w*)\s*$/.exec(head);
  if (!name) return null;
  const before = head.slice(0, name.index);
  // `Foo::bar();` is not a declaration; operators and macros (`Q_DECLARE_METATYPE(X);`) are left out.
  if (/::\s*$/.test(before) || /\boperator\s*$/.test(before) || /^[A-Z][A-Z0-9_]+$/.test(name[1]!)) return null;
  const type = before.replace(SPECIFIERS, " ").trim();
  const ctor = scope?.kind === "record" && name[1]!.replace(/^~/, "") === scope.name;
  if (!type && !ctor) return null;
  if (/[=(){}]/.test(type) || /^(else|case|goto|delete|new|throw)$/.test(type)) return null;
  // A Qt signal declared on its own: moc writes its body.
  if (/\bQ_SIGNAL\b/.test(before)) return null;
  const params = body.slice(open + 1, close);
  if (!splitTopLevel(params).every(isParameter)) return null;
  const declFrom = start + lead;
  const from = declFrom + name.index;
  return {
    name: name[1]!,
    from,
    to: from + name[1]!.length,
    declFrom,
    declTo: end,
    open: declFrom + open,
    close: declFrom + close,
    scopes: scopePath(stack),
    member: scope?.kind === "record",
    templated: stack.some((s) => s.templated) || /\btemplate\s*</.test(before),
  };
}

/**
 * Calls `visit` for each statement of `masked` (`masked[start, end)`) at file scope, in namespaces,
 * `extern "C"` blocks and classes, inside `stack`. `end` is its `;`, or the `{` of its body
 * (a `typedef struct { … } Name;` is visited at both).
 */
function eachStatement(masked: string, visit: (start: number, end: number, stack: readonly Scope[]) => void) {
  const stack: Scope[] = [];
  let start = 0;
  // Parentheses open in the current statement, and braces opened inside them (`int r = {1, 2}` as a
  // default argument): those are part of the statement, not a body.
  let parens = 0;
  let inner = 0;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]!;
    const scope = stack.at(-1);
    if (scope?.kind !== "other" && parens > 0 && (c === "{" || (c === "}" && inner > 0))) {
      inner += c === "{" ? 1 : -1;
      continue;
    }
    if (scope?.kind !== "other" && (c === "(" || c === ")")) parens = Math.max(0, parens + (c === "(" ? 1 : -1));
    if (c === "{" || c === "}" || c === ";") parens = 0;
    if (c === "{") {
      if (scope?.kind !== "other") visit(start, i, stack);
      const header = masked.slice(start, i);
      stack.push({ ...scopeOf(header, scope), typedefAt: /^\s*typedef\b/.test(header) ? start : undefined });
      start = i + 1;
    } else if (c === "}") {
      start = stack.pop()?.typedefAt ?? i + 1;
    } else if (scope?.kind === "other") {
      continue;
    } else if (c === ";") {
      visit(start, i, stack);
      start = i + 1;
    } else if (c === ":" && masked[i + 1] !== ":" && masked[i - 1] !== ":" && scope?.kind === "record") {
      const label =
        /(?:^|\s)((?:public|private|protected)(?:\s+(?:slots|Q_SLOTS))?|signals|Q_SIGNALS|slots|Q_SLOTS)\s*$/.exec(
          masked.slice(start, i),
        );
      if (label) {
        scope.signals = /^(signals|Q_SIGNALS)$/.test(label[1]!);
        start = i + 1;
      }
    }
  }
}

/**
 * The function declarations without a body in `text`: at file scope, in namespaces, `extern "C"`
 * blocks and classes (not in a class's Qt `signals:` section, whose bodies moc writes).
 */
export function functionPrototypes(text: string): Prototype[] {
  const masked = maskCode(text);
  const out: Prototype[] = [];
  eachStatement(masked, (start, end, stack) => {
    const p = masked[end] === ";" ? prototype(masked, start, end, stack) : null;
    if (p) out.push(p);
  });
  return out;
}

/** A class, struct, union or enum that a statement declares or defines (not `struct Item *next`). */
const TYPE_NAME =
  /^(?:typedef\s|template\s*<.*>)?\s*(?:class|struct|union|enum(?:\s+(?:class|struct))?)\b\s*(?:(?:\[\[[^\]]*\]\]|\w+\s*\((?:[^()]|\([^()]*\))*\))\s*)*(?:[A-Z_][A-Z0-9_]*\s+(?!final\b)(?=\w))?(\w+)\s*(?:$|final\b|:(?!:))/;
/** `using Name = …`, or a name brought in with `using Base::Name`. */
const USING_NAME =
  /^(?:template\s*<.*>\s*)?using\s+(?!namespace\b)(?:(\w+)\s*(?:\[\[[^\]]*\]\]\s*)?=|[^=]*::\s*(\w+)$)/;
/** A constant, which may be a template argument (`std::array<int, kSize>`). */
const CONSTANT_NAME = /^(?=[^=(]*\b(?:static|const|constexpr)\b)[^=(]*[\s*&>](\w+)\s*(?:=|$)/;

/** The names of types and constants that `stmt` declares. */
function declaredNames(stmt: string): string[] {
  const s = stmt
    .replace(/\{[^]*\}/, " ")
    .replace(/\s+/g, " ")
    .trim();
  const name = TYPE_NAME.exec(s)?.[1];
  if (name) return [name];
  const using = USING_NAME.exec(s);
  if (using) return [using[1] ?? using[2]!];
  if (s.startsWith("typedef "))
    // `typedef int Id, *IdPtr`, `typedef void (*Handler)(int)`, `typedef char Name[8]`.
    return splitTopLevel(s).flatMap(
      (part) =>
        /\(\s*(?:\w+::)*\s*[*&]+\s*(\w+)/.exec(part)?.[1] ?? /(\w+)\s*(?:\[[^\]]*\]\s*)*$/.exec(part)?.[1] ?? [],
    );
  const constant = CONSTANT_NAME.exec(s)?.[1];
  return constant ? [constant] : [];
}

/** The names declared in `masked`, by the namespace or class they are in (`"net::Bluetooth"`, `""` at file scope). */
function namesByScope(masked: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  eachStatement(masked, (start, end, stack) => {
    const path = scopePath(stack).join("::");
    const names = out.get(path) ?? new Set();
    out.set(path, names);
    const stmt = masked.slice(start, end);
    for (const name of declaredNames(stmt)) names.add(name);
    // The enumerators of an unscoped enum are names of the scope around it.
    if (masked[end] === "{" && /^\s*(?:typedef\s+)?enum\b(?!\s+(?:class|struct)\b)/.test(stmt))
      for (const [, name] of masked.slice(end, masked.indexOf("}", end)).matchAll(/[{,]\s*(\w+)/g)) names.add(name!);
  });
  return out;
}

/**
 * `type`, the return type of `p`, as it reads at file scope: a name declared in the classes and
 * namespaces around `p` gets them in front (`Item` → `net::Cache::Item`). Only the return type needs
 * it: what follows the function's qualified name is looked up in its class already.
 */
function qualifiedType(type: string, masked: string, p: Prototype): string {
  const scopes = p.scopes.flatMap((s) => s.split("::"));
  if (!scopes.length) return type;
  const names = namesByScope(masked.slice(0, p.declFrom));
  // Comments, literals and what follows a `::` are matched whole, so no name is found in them.
  const token = /\/\*[^]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|::\s*(?:template\s+)?\w+|\w+/g;
  return type.replace(token, (word) => {
    for (let n = scopes.length; n > 0; n--) {
      const path = scopes.slice(0, n).join("::");
      if (names.get(path)?.has(word)) return `${path}::${word}`;
    }
    return word;
  });
}

/** Whether go to definition on a prototype at `line` of `path` found nothing but the prototype itself. */
export function onlyItself(locations: readonly Location[], path: string, line: number): boolean {
  return locations.length > 0 && locations.every((l) => samePath(l.path, path) && l.range.start.line === line);
}

// ------------------------------------------------------------------ fixes

const isHeader = (path: string) => /\.(h|hh|hpp|hxx|h\+\+|inl|ipp|tpp|cuh)$/i.test(path);
const isSource = (path: string) => /\.(c|cc|cpp|cxx|c\+\+|cu|m|mm)$/i.test(path);

/** `[from, to)` of each top-level comma-separated part of `masked[from, to)`. */
function topLevelParts(masked: string, from: number, to: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i++) {
    const c = masked[i]!;
    if ("(<[{".includes(c)) depth++;
    else if (")>]}".includes(c)) depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      parts.push([start, i]);
      start = i + 1;
    }
  }
  parts.push([start, to]);
  return parts;
}

/** First top-level `=` of `masked[from, to)` (a default value), or `to`. */
function defaultAt(masked: string, from: number, to: number): number {
  let depth = 0;
  for (let i = from; i < to; i++) {
    const c = masked[i]!;
    if ("(<[{".includes(c)) depth++;
    else if (")>]}".includes(c)) depth = Math.max(0, depth - 1);
    else if (c === "=" && depth === 0) return i;
  }
  return to;
}

/** `code` without its `//` comments, which would swallow what follows once its lines are joined. */
const withoutLineComments = (code: string) =>
  code.replace(/"(?:\\.|[^"\\\n])*"|\/\*[^]*?\*\/|\/\/[^\n]*/g, (token) => (token.startsWith("//") ? " " : token));

/**
 * The out-of-class definition of `p`, qualified with its namespaces and classes, with an empty body:
 * without default arguments and the specifiers only a declaration takes (`virtual`, `static` of a
 * member, `extern "C"`, `explicit`, `override`, attributes). A return type declared in those
 * namespaces and classes is qualified too.
 */
export function definitionText(text: string, p: Prototype): string {
  const masked = maskCode(text);
  const drop = p.member
    ? /\b(explicit|virtual|static|inline|extern|friend|Q_INVOKABLE|Q_SCRIPTABLE|Q_SLOT)\b|\[\[[^\]]*\]\]/g
    : /\bextern\s*"[^"]*"|\b(inline|extern|Q_INVOKABLE)\b|\[\[[^\]]*\]\]/g;
  const code = (from: number, to: number) => withoutLineComments(text.slice(from, to));
  const head = qualifiedType(code(p.declFrom, p.from).replace(drop, " ").replace(/\s+/g, " ").trim(), masked, p);
  const params = topLevelParts(masked, p.open + 1, p.close)
    .map(([from, to]) =>
      code(from, defaultAt(masked, from, to))
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .join(", ");
  const tail = code(p.close + 1, p.declTo)
    .replace(/\b(override|final|Q_DECL_OVERRIDE|Q_DECL_FINAL)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const name = [...p.scopes, p.name].join("::");
  const space = head && !/[*&]$/.test(head) ? " " : "";
  return `${head}${space}${name}(${params})${tail ? ` ${tail}` : ""} {\n}\n`;
}

/** Implement Inline: the declaration gets an empty body (`inline` too, for a function in a header). */
export function implementInline(view: EditorView, p: Prototype) {
  const state = view.state;
  const line = state.doc.lineAt(p.declFrom);
  const indent = /^\s*/.exec(line.text)![0];
  const unit = state.facet(indentUnit) || "    ";
  const head = state.doc.sliceString(p.declFrom, p.from);
  const path = docOf(view)?.path ?? "";
  const inline = !p.member && isHeader(path) && !/\b(inline|constexpr|consteval|template)\b/.test(head);
  const body = ` {\n${indent}${unit}\n${indent}}`;
  const shift = inline ? "inline ".length : 0;
  // `inline` can't stand in front of `extern "C"` or an attribute.
  const lead = /^(?:extern\s*"[^"]*"\s*|\[\[[^\]]*\]\]\s*)*/.exec(head)![0].length;
  view.dispatch({
    changes: [
      ...(inline ? [{ from: p.declFrom + lead, insert: "inline " }] : []),
      { from: p.declTo, to: p.declTo + 1, insert: body },
    ],
    selection: EditorSelection.cursor(p.declTo + shift + ` {\n${indent}${unit}`.length),
    scrollIntoView: true,
  });
}

/**
 * Create Definition: an empty definition at the end of the header's source file (found as Switch
 * Header/Source finds it), or of this file when it is a source file; the caret goes into its body.
 */
export async function createDefinition(view: EditorView, p: Prototype) {
  const doc = docOf(view);
  if (!doc) return;
  const definition = definitionText(view.state.doc.toString(), p);
  let target = doc.path;
  if (isHeader(doc.path)) {
    const other = await switchHeaderSource(
      doc.path,
      () => lspRequest(() => commands.lspSwitchSourceHeader(nextRequestId(), doc.doc)),
      (name) => call(commands.findFilesNamed(name)),
    );
    if (!other || !isSource(other)) {
      showHint(view, tx("This header has no source file: use Implement Inline"));
      return;
    }
    target = other;
  }
  const attachment = await attachDocument(target);
  try {
    const text = attachment.contents();
    const end = text.length;
    const insert = `${text.toString().endsWith("\n") || !end ? "" : "\n"}${end ? "\n" : ""}${definition}`;
    attachment.edit({ from: end, insert });
    const after = attachment.contents();
    const caret = offsetToPos(after, end + insert.indexOf(" {\n") + 3);
    await openCodeLocation(target, { line: caret.line, col: caret.col });
  } finally {
    attachment.release();
  }
}

/** What was found defined nowhere, per document text (the fixes read it). */
const found = new WeakMap<Text, Prototype[]>();

/** Records what was found defined nowhere in `text`, for the fixes. */
export function rememberUnimplemented(text: Text, list: Prototype[]) {
  found.set(text, list);
}

function unimplementedFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const p = found.get(view.state.doc)?.find((x) => x.from <= to && x.to >= from);
  if (!p) return [];
  return [
    ...(p.templated
      ? []
      : [
          {
            id: "cpp.createDefinition",
            label: tx("Create Definition"),
            quickFix: true,
            emphasis: true,
            run: () => createDefinition(view, p),
          },
        ]),
    { id: "cpp.implementInline", label: tx("Implement Inline"), quickFix: true, run: () => implementInline(view, p) },
  ];
}

const C_FAMILY = ["c", "cpp", "objective-c", "objective-cpp"];
// The problem's fixes (its tooltip, the Problems view), and the same rows in ⌥↵ at the caret.
registerLanguageSemantics(C_FAMILY, {
  quickFixes: unimplementedFixes,
  intentions: (view) => {
    const { from, to } = view.state.selection.main;
    return unimplementedFixes(view, from, to);
  },
});

// ------------------------------------------------------------------ inspection

const MAX_PROTOTYPES = 300;
/** The servers answering for C-family files: another language's busy server does not hold the results. */
const SERVERS = ["clangd", "sourcekit-lsp"];

const enabled = () => inspectionProfile()[CPP_UNIMPLEMENTED_INSPECTION]?.enabled !== false;

function diagnostic(text: Text, p: Prototype): Diagnostic {
  return {
    range: { start: offsetToPos(text, p.from), end: offsetToPos(text, p.to) },
    severity: "info",
    message: tx`Function '${p.name}' is declared but never defined`,
    source: "C/C++",
    code: null,
    unnecessary: true,
  };
}

class UnimplementedPlugin {
  private schedule = debounce(() => void this.run(), 1500);
  /** Results for `cacheDoc`: `from:name` → defined nowhere. */
  private cache = new Map<string, boolean>();
  private cacheDoc: Text | null = null;
  private request: RequestId | null = null;
  private path: string | null;
  private offSettled: () => void;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, CPP_UNIMPLEMENTED_PRODUCER);
    this.schedule();
    // Definitions found by indexing that was still running.
    this.offSettled = onServerSettled(() => {
      this.cache.clear();
      this.cacheDoc = null;
      this.schedule();
    });
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
  }

  update(u: ViewUpdate) {
    if (u.docChanged) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offSettled();
    this.offProfile();
    this.cancel();
    this.release?.();
  }

  private cancel() {
    if (this.request !== null) void commands.cancelRequest(this.request).catch(() => {});
    this.request = null;
  }

  private publish(text: Text, list: Prototype[]) {
    if (!this.path) return;
    rememberUnimplemented(text, list);
    setFileDiagnostics(
      this.path,
      CPP_UNIMPLEMENTED_PRODUCER,
      list.map((p) => diagnostic(text, p)),
    );
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private async run() {
    const view = this.view;
    const doc = docOf(view);
    if (!doc || isLibrarySource(doc)) return;
    const text = view.state.doc;
    if (!enabled()) {
      this.publish(text, []);
      return;
    }
    // Keep what is shown while clangd indexes: its answers may still miss definitions.
    if (serverBusy(SERVERS)) return;
    if (this.cacheDoc !== text) {
      this.cache.clear();
      this.cacheDoc = text;
    }
    const protos = functionPrototypes(text.toString()).slice(0, MAX_PROTOTYPES);
    const key = (p: Prototype) => `${p.from}:${p.name}`;
    const missing = protos.filter((p) => !this.cache.has(key(p)));
    if (missing.length) {
      this.cancel();
      const request = (this.request = nextRequestId());
      const positions = missing.map((p) => offsetToPos(text, p.from));
      let answers: Location[][];
      try {
        answers = await lspRequest(
          () => commands.lspGotos(request, doc.doc, "definition", positions),
          () => this.request === request && view.state.doc === text,
        );
      } catch {
        return;
      } finally {
        if (this.request === request) this.request = null;
      }
      if (view.state.doc !== text || serverBusy(SERVERS)) return;
      missing.forEach((p, i) => this.cache.set(key(p), onlyItself(answers[i] ?? [], doc.path, positions[i]!.line)));
    }
    this.publish(
      text,
      protos.filter((p) => this.cache.get(key(p))),
    );
  }
}

/** Reports the C / C++ functions declared but defined nowhere. */
export function unimplementedFunctionsExtension(): Extension {
  return ViewPlugin.fromClass(UnimplementedPlugin);
}
