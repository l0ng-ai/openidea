/**
 * Generate (⌘N / Alt+Insert) in a C++ class or struct, as in CLion: a constructor initializing
 * the chosen fields, getters, setters, equality operators and a stream output operator. The
 * members are written inline in the class, at the end of its body, in a `public:` section.
 *
 * The class is read from the text (comments and literals masked), which is enough for the field
 * declarations these generators need; clangd's own generate actions are listed beside them.
 */
import type { EditorView } from "@codemirror/view";
import { indentUnit } from "@codemirror/language";
import { showHint } from "../../hint";
import { chooseMembers } from "../../memberChooser";
import { maskCode } from "./scan";
import type { GenerateEntry } from "../languages";

export interface CppField {
  name: string;
  /** Declared type with its qualifiers, `*` and `&` (`const std::string &`); the element type of an array. */
  type: string;
  /** The size of an array field, with its brackets (`[4]`). */
  array?: string;
  /** `const` or a reference: no setter. */
  readOnly: boolean;
}

export interface CppRecord {
  kind: "class" | "struct";
  name: string;
  /** Offset of the body's `{`. */
  open: number;
  /** Offset of the body's `}`. */
  close: number;
}

const ID = /[A-Za-z_][A-Za-z0-9_]*/;
const HEADER = new RegExp(
  `\\b(class|struct)\\s+(?:(?:alignas\\s*\\([^)]*\\)|\\[\\[[^\\]]*\\]\\])\\s*)*(?:${ID.source}::)*(${ID.source})(?:\\s*<[^{;]*>)?(?:\\s+final)?\\s*(?::[^{;]*)?$`,
);
const SKIP_DECL =
  /^(using|typedef|friend|static|template|static_assert|enum|class|struct|union|namespace|public|private|protected|virtual|explicit|operator|inline\s+static|constexpr\s+static)\b/;
const SCALAR =
  /^(const\s+)?((unsigned|signed|short|long|int|char|double)(\s+(unsigned|signed|short|long|int|char|double))*|bool|char8_t|char16_t|char32_t|wchar_t|float|size_t|std::size_t|ptrdiff_t|std::ptrdiff_t|u?int(8|16|32|64|ptr|max)?_t|std::u?int(8|16|32|64|ptr|max)?_t|auto)$/;
/** A `const` written after the type it applies to (`char *const`, `int const`). */
const EAST_CONST = /\s*\bconst$/;
/** Types that can only be moved, also as an argument of another type (`std::vector<std::unique_ptr<T>>`). */
const MOVE_ONLY =
  /\bstd::(unique_ptr|unique_lock|shared_lock|future|promise|packaged_task|move_only_function|thread|jthread|[io]?fstream|[io]?stringstream)\b/g;
/** Types that can be neither copied nor moved. */
const PINNED =
  /^(const\s+)?(::)?std::(atomic(?!_ref)\w*|\w*mutex|condition_variable(_any)?|once_flag|lock_guard|scoped_lock|latch|barrier|\w+_semaphore|stop_callback)\b(?!(<.*>)?::)/;
/** Types holding a callable, which have no `==` or `<<`, also as an argument of another type. */
const CALLABLE = /\bstd::(function|function_ref|move_only_function|copyable_function|packaged_task)\b/g;
/** A template given a function signature (`std::function<void(int)>`). */
const SIGNATURE = /([\w:]+)\s*<[^<>()]*\(/g;

/** Words that can't name a parameter, with the spelled-out operators (`and`, `not`). */
const KEYWORDS = new Set(
  (
    "alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t char16_t char32_t class compl " +
    "concept const consteval constexpr constinit const_cast continue co_await co_return co_yield decltype default " +
    "delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long " +
    "mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public register " +
    "reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template " +
    "this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t " +
    "while xor xor_eq"
  ).split(" "),
);

/** Whether `type` is or has as an argument one of the `names`, other than for a member type (`std::thread::id`). */
function mentions(type: string, names: RegExp): boolean {
  return [...type.matchAll(names)].some((m) => {
    let i = m.index + m[0].length;
    if (type[i] === "<") {
      let depth = 0;
      do {
        if (type[i] === "<") depth++;
        else if (type[i] === ">") depth--;
        i++;
      } while (depth && i < type.length);
    }
    return !type.startsWith("::", i);
  });
}

/** Whether a type with parentheses is one from `std`. Whether others (`boost::signals2::signal<void()>`) can be copied is not known. */
const isStdType = (type: string) =>
  /^(const\s+)?(::)?std::/.test(type) && [...type.matchAll(SIGNATURE)].every((m) => /^(::)?std::/.test(m[1]!));

/** The class or struct whose body directly or indirectly contains `pos` (the innermost one). */
export function enclosingRecord(masked: string, pos: number): CppRecord | null {
  const stack: number[] = [];
  for (let i = 0; i < pos && i < masked.length; i++) {
    if (masked[i] === "{") stack.push(i);
    else if (masked[i] === "}") stack.pop();
  }
  for (let s = stack.length - 1; s >= 0; s--) {
    const open = stack[s]!;
    let start = open - 1;
    while (start >= 0 && !";{}".includes(masked[start]!)) start--;
    const header = masked
      .slice(start + 1, open)
      .replace(/\s+/g, " ")
      .trim();
    const m = HEADER.exec(header);
    if (!m) continue;
    // `enum class` / `enum struct` bodies hold enumerators, not members.
    if (/\benum\s+(class|struct)\b/.test(header)) return null;
    const close = matchingBrace(masked, open);
    if (close < 0) return null;
    return { kind: m[1] as "class" | "struct", name: m[2]!, open, close };
  }
  return null;
}

function matchingBrace(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "{") depth++;
    else if (masked[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/** The name of an operator function written with angle brackets (`operator<`, `operator<<=`, `operator->`). */
const ANGLE_OPERATOR = /\boperator\s*(?:<=>|<<?=?|>>?=?|->\*?)/y;

/**
 * Index of the first `ch` outside the brackets of `s`, or -1. `<` and `>` inside `()` or `[]`, and
 * in the name of an operator function, are not brackets, nor is the shift in `1 << 4`.
 */
function topLevel(s: string, ch: string): number {
  const open: string[] = [];
  for (let i = 0; i < s.length; i++) {
    ANGLE_OPERATOR.lastIndex = i;
    if (s[i] === "o" && ANGLE_OPERATOR.test(s)) i = ANGLE_OPERATOR.lastIndex;
    const c = s[i]!;
    if (c === ch && !open.length) return i;
    const inside = open.at(-1);
    if (c === "<" && s[i + 1] === "<") i++;
    else if (c === "<") {
      if (inside !== "(" && inside !== "[") open.push(c);
    } else if (c === ">") {
      if (inside === "<") open.pop();
    } else if ("([{".includes(c)) open.push(c);
    else if (")]}".includes(c)) {
      while (open.at(-1) === "<") open.pop();
      open.pop();
    }
  }
  return -1;
}

function splitTopLevel(s: string, ch: string): string[] {
  const parts: string[] = [];
  let rest = s;
  for (let i = topLevel(rest, ch); i >= 0; i = topLevel(rest, ch)) {
    parts.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }
  parts.push(rest);
  return parts;
}

/**
 * What follows a `}` that doesn't end a declaration: another initializer or the body (`,`, `{`), `;`,
 * or the rest of an expression (`f({}) {`, `T{}.x`). No declaration starts with these.
 */
const AFTER_INITIALIZER = /\s*(?:[{,;.()\]<>=!?|&^+\-*/%]|:(?!:)|\[(?!\[))/y;

/**
 * The statements directly in the body of `rec` (nested bodies left out) with the access each one
 * has, and the access in effect at the end of the body.
 */
function bodyStatements(
  masked: string,
  rec: CppRecord,
): { statements: Array<{ text: string; access: string }>; end: string } {
  const statements: Array<{ text: string; access: string }> = [];
  let access = rec.kind === "class" ? "private" : "public";
  let depth = 0;
  let current = "";
  for (let i = rec.open + 1; i < rec.close; i++) {
    const c = masked[i]!;
    if (c === "{") {
      if (depth === 0) current += " {}";
      depth++;
      continue;
    }
    if (c === "}") {
      depth--;
      // A function body (or a constructor's) ends its declaration without `;`, a brace initializer
      // (`: x_{x}, y_{y} {}`, `Options o = {}`) doesn't.
      if (depth === 0 && topLevel(current, "(") >= 0) {
        AFTER_INITIALIZER.lastIndex = i + 1;
        if (!AFTER_INITIALIZER.test(masked)) current = "";
      }
      continue;
    }
    if (depth > 0) continue;
    if (c === ";") {
      statements.push({ text: current.trim(), access });
      current = "";
      continue;
    }
    current += c;
    const label = /(?:^|\s)(public|private|protected)\s*:$/.exec(current);
    if (label && masked[i + 1] !== ":") {
      access = label[1]!;
      current = "";
    }
  }
  return { statements, end: access };
}

/** The non-static data members of `rec`, in declaration order. */
export function recordFields(masked: string, rec: CppRecord): CppField[] {
  const fields: CppField[] = [];
  for (const { text } of bodyStatements(masked, rec).statements) {
    let decl = text.replace(/\[\[[^\]]*\]\]/g, "").trim();
    if (!decl || SKIP_DECL.test(decl) || /\b(static|operator)\b/.test(decl)) continue;
    decl = decl.replace(/^(mutable|inline)\s+/, "");
    const declarators = splitTopLevel(decl, ",");
    let baseType: string | null = null;
    for (const [k, part] of declarators.entries()) {
      // Leave out the initializer (`= 0`, `{}`) and a bit-field width.
      let d = part;
      const eq = topLevel(d, "=");
      if (eq >= 0) d = d.slice(0, eq);
      const brace = d.indexOf("{");
      if (brace >= 0) d = d.slice(0, brace);
      d = d.replace(/:\s*\d+\s*$/, "").trim();
      // Functions and pointers to functions are not fields these generators handle.
      if (topLevel(d, "(") >= 0) {
        if (k === 0) break;
        continue;
      }
      const bracket = topLevel(d, "[");
      const array = bracket < 0 ? undefined : d.slice(bracket);
      if (bracket >= 0) d = d.slice(0, bracket).trim();
      const m = new RegExp(`^(.*?)([*&\\s]*)(${ID.source})$`).exec(d);
      if (!m) break;
      const type: string | null = k === 0 ? m[1]!.trim() : baseType;
      if (!type || /^(return|delete|default)$/.test(type)) break;
      // A function whose parameter list was taken for a template argument (`Table<N < 4> f() const`).
      if (/\)$/.test(type) || /^(const|noexcept|override|final)$/.test(m[3]!)) break;
      if (type.includes("(") && !isStdType(type)) break;
      if (k === 0) baseType = type;
      const ptr = m[2]!.replace(/\s+/g, "");
      const full = (ptr ? `${type} ${ptr}` : type).trim();
      // Nor are arrays of arrays and arrays without a size (a flexible array member).
      if (array && (topLevel(array.slice(1), "[") >= 0 || /^\[\s*0?\s*\]$/.test(array))) continue;
      fields.push({
        name: m[3]!,
        type: full,
        ...(array && { array }),
        readOnly: (/^const\b/.test(type) && !ptr.includes("*")) || (!ptr && EAST_CONST.test(type)) || ptr.includes("&"),
      });
    }
  }
  return fields;
}

/** `m_value`, `mValue`, `_value`, `value_` → `value`. */
export function baseName(field: string): string {
  const stripped = field
    .replace(/^m_(?=[A-Za-z])/, "")
    .replace(/^m(?=[A-Z])/, "")
    .replace(/^_+(?=[A-Za-z])/, "")
    .replace(/_+$/, "");
  return stripped ? stripped.charAt(0).toLowerCase() + stripped.slice(1) : field;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const isScalar = (type: string) => SCALAR.test(type.replace(/\s+/g, " ")) || /[*]$/.test(type);
const isBool = (type: string) => /^(const\s+)?bool$/.test(type);

/** The type of a field without the reference and `const` of the field itself. */
const bareType = (f: CppField) => f.type.replace(/\s*&+$/, "").replace(EAST_CONST, "");
const isPointer = (f: CppField) => bareType(f).endsWith("*");

const isPinned = (f: CppField) => PINNED.test(f.type) && !isPointer(f) && !f.type.endsWith("&");
const isMoved = (f: CppField) =>
  f.type.endsWith("&") ? f.type.endsWith("&&") : mentions(f.type, MOVE_ONLY) && !isPointer(f);

/** How a field is returned: by value for scalars and pointers, an array as a pointer to its first element, else by const reference. */
function returnType(f: CppField): string {
  const bare = bareType(f);
  if (f.array) return isPointer(f) ? `${bare}const *` : `const ${bare.replace(/^const\s+/, "")} *`;
  if (isPointer(f)) return bare;
  if (isScalar(bare)) return bare.replace(/^const\s+/, "");
  return `const ${bare.replace(/^const\s+/, "")} &`;
}

/** How a field's new value is passed: a reference field binds to the argument itself, a move-only one is moved from it. */
function paramType(f: CppField): string {
  if (f.type.endsWith("&")) return f.type;
  return isMoved(f) ? bareType(f).replace(/^const\s+/, "") : returnType(f);
}

/**
 * The parameters that set `fields`: `value` for `m_value`, or the field's own name when the short one is a keyword
 * (`class_`), stands for another of the fields too, or would hide a type named after it (`state state_, state last_`).
 */
function paramNames(fields: readonly CppField[]): string[] {
  const own = new Set(fields.map((f) => f.name));
  const used = new Set<string>();
  return fields.map((f, i) => {
    const base = baseName(f.name);
    const hidesType = () =>
      fields.slice(i + 1).some((g) => new RegExp(`(?:^|[^\\w:])${base}\\b(?!\\s*::)`).test(g.type));
    const name = KEYWORDS.has(base) || own.has(base) || used.has(base) || hidesType() ? f.name : base;
    used.add(name);
    return name;
  });
}

const passed = (f: CppField, param: string) => (isMoved(f) ? `std::move(${param})` : param);

const join = (type: string, name: string) => (/[*&]$/.test(type) ? `${type}${name}` : `${type} ${name}`);

export function getterName(f: CppField): string {
  return `${isBool(f.type) && !f.array ? "is" : "get"}${cap(baseName(f.name))}`;
}

export function setterName(f: CppField): string {
  return `set${cap(baseName(f.name))}`;
}

export function constructorText(rec: CppRecord, fields: readonly CppField[], indent: string): string {
  const names = paramNames(fields);
  const params = fields.map((f, i) => join(paramType(f), names[i]!)).join(", ");
  const init = fields.map((f, i) => `${f.name}(${passed(f, names[i]!)})`).join(", ");
  const explicit = fields.length === 1 ? "explicit " : "";
  return `${indent}${explicit}${rec.name}(${params})${init ? ` : ${init}` : ""} {}`;
}

export function getterText(f: CppField, indent: string, unit: string): string {
  return `${indent}${join(returnType(f), getterName(f))}() const {\n${indent}${unit}return ${f.name};\n${indent}}`;
}

export function setterText(f: CppField, indent: string, unit: string): string {
  const p = paramNames([f])[0]!;
  const self = p === f.name ? `this->${f.name}` : f.name;
  return `${indent}void ${setterName(f)}(${join(paramType(f), p)}) {\n${indent}${unit}${self} = ${passed(f, p)};\n${indent}}`;
}

const equalText = (f: CppField) =>
  f.array
    ? `std::equal(std::begin(${f.name}), std::end(${f.name}), std::begin(other.${f.name}))`
    : `${f.name} == other.${f.name}`;

export function equalityText(rec: CppRecord, fields: readonly CppField[], indent: string, unit: string): string {
  const body = fields.length ? fields.map(equalText).join(` &&\n${indent}${unit}${unit}`) : "true";
  return (
    `${indent}bool operator==(const ${rec.name} &other) const {\n${indent}${unit}return ${body};\n${indent}}\n\n` +
    `${indent}bool operator!=(const ${rec.name} &other) const {\n${indent}${unit}return !(*this == other);\n${indent}}`
  );
}

export function streamText(rec: CppRecord, fields: readonly CppField[], indent: string, unit: string): string {
  const parts = fields.map((f, i) => `"${i ? " " : ""}${f.name}: " << obj.${f.name}`).join(" << ");
  return (
    `${indent}friend std::ostream &operator<<(std::ostream &os, const ${rec.name} &obj) {\n` +
    `${indent}${unit}return os${parts ? ` << ${parts}` : ""};\n${indent}}`
  );
}

/** Inserts `members` (indented by the callback) at the end of the body of `rec`, in a public section. */
export function insertIntoRecord(
  view: EditorView,
  masked: string,
  rec: CppRecord,
  members: (indent: string, unit: string) => string,
) {
  const doc = view.state.doc;
  const unit = view.state.facet(indentUnit) || "    ";
  const closeLine = doc.lineAt(rec.close);
  const openLine = doc.lineAt(rec.open);
  // `};` alone on its line is indented like the class; otherwise use the line opening the body.
  const closeAlone = !doc.sliceString(closeLine.from, rec.close).trim();
  const classIndent = /^\s*/.exec(closeAlone ? closeLine.text : openLine.text)![0];
  const label = bodyStatements(masked, rec).end === "public" ? "" : `${classIndent}public:\n`;
  const body = members(classIndent + unit, unit);
  // A blank line separates the members from what precedes them (unless one is there already).
  const before = doc.sliceString(rec.open + 1, closeAlone ? closeLine.from : rec.close);
  const separated = !before.trim() || /\n[ \t]*\n[ \t]*$/.test(before);
  const block = `${separated ? "" : "\n"}${label}${body}\n`;
  const changes = closeAlone
    ? { from: closeLine.from, insert: block }
    : { from: rec.close, insert: `\n${block}${classIndent}` };
  view.dispatch({ changes, scrollIntoView: true });
}

/** Adds `#include <header>` after the last include when no include gives `std::ostream`. */
function ensureInclude(view: EditorView, header: string, satisfiedBy: RegExp) {
  const text = view.state.doc.toString();
  if (satisfiedBy.test(text)) return;
  const includes = [...text.matchAll(/^#\s*include\b.*$/gm)];
  // Without includes, after the header's `#pragma once` or include guard.
  const last =
    includes.at(-1) ??
    /^#\s*pragma\s+once\b.*$/m.exec(text) ??
    /^#\s*ifndef\s+(\w+)\s*\n#\s*define\s+\1\b.*$/m.exec(text);
  const at = last ? last.index! + last[0].length : 0;
  view.dispatch({ changes: { from: at, insert: last ? `\n#include <${header}>` : `#include <${header}>\n\n` } });
}

function context(view: EditorView) {
  const masked = maskCode(view.state.doc.toString());
  const rec = enclosingRecord(masked, view.state.selection.main.head);
  return rec ? { masked, rec, fields: recordFields(masked, rec) } : null;
}

async function chooseFields(
  view: EditorView,
  title: string,
  fields: readonly CppField[],
  checked = true,
): Promise<CppField[] | null> {
  const before = view.state.doc;
  const ids = await chooseMembers(view, {
    title,
    members: fields.map((f, i) => ({
      id: String(i),
      label: f.name,
      detail: f.array ? `${f.type} ${f.array}` : f.type,
      icon: "field",
      checked,
    })),
  });
  if (!ids || !view.state.doc.eq(before)) return null;
  return ids.map((id) => fields[Number(id)]!);
}

/** Names of the functions `rec` declares: its body without the nested bodies (calls made in them don't count). */
function existingMembers(masked: string, rec: CppRecord): Set<string> {
  let top = "";
  let depth = 0;
  for (let i = rec.open + 1; i < rec.close; i++) {
    const c = masked[i]!;
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (depth === 0) top += c;
  }
  const names = new Set<string>();
  for (const m of top.matchAll(new RegExp(`(${ID.source})\\s*\\(`, "g"))) names.add(m[1]!);
  return names;
}

type Generator = (
  ctx: NonNullable<ReturnType<typeof context>>,
  chosen: CppField[],
) => (indent: string, unit: string) => string;

async function run(
  view: EditorView,
  opts: { title: string; filter?: (f: CppField, taken: Set<string>) => boolean; allowEmpty?: boolean; none: string },
  generate: Generator,
  after?: (chosen: readonly CppField[]) => void,
) {
  const ctx = context(view);
  if (!ctx) return;
  const taken = existingMembers(ctx.masked, ctx.rec);
  const fields = opts.filter ? ctx.fields.filter((f) => opts.filter!(f, taken)) : ctx.fields;
  if (!fields.length && !opts.allowEmpty) {
    showHint(view, opts.none);
    return;
  }
  const chosen = fields.length ? await chooseFields(view, opts.title, fields) : [];
  if (!chosen || (!chosen.length && !opts.allowEmpty)) return;
  insertIntoRecord(view, ctx.masked, ctx.rec, generate(ctx, chosen));
  after?.(chosen);
}

export const generateCppConstructor = (view: EditorView) =>
  run(
    view,
    {
      title: "Choose Fields to Initialize by Constructor",
      filter: isAssignable,
      allowEmpty: true,
      none: "",
    },
    (ctx, chosen) => (indent) => constructorText(ctx.rec, chosen, indent),
  );

/** An array can't be initialized from or assigned a parameter. */
const isAssignable = (f: CppField) => !f.array && !isPinned(f);
/** A pointer to a callable, smart or not, can be compared and written. */
const isCallable = (f: CppField) =>
  mentions(f.type, CALLABLE) && !isPointer(f) && !/^(const\s+)?(::)?std::(shared|unique)_ptr\b/.test(f.type);
/** `<<` writes the address of an array, and reads a `char` array up to a NUL it may not have. */
const isStreamable = (f: CppField) => !isCallable(f) && !f.array;

/** A field without a getter yet / a writable field without a setter yet. */
const needsGetter = (f: CppField, taken: Set<string>) => !taken.has(getterName(f));
const needsSetter = (f: CppField, taken: Set<string>) => !f.readOnly && isAssignable(f) && !taken.has(setterName(f));
const needsAccessor = (f: CppField, taken: Set<string>) => needsGetter(f, taken) || needsSetter(f, taken);

export const generateCppGetters = (view: EditorView) =>
  run(
    view,
    {
      title: "Choose Fields to Generate Getters For",
      filter: needsGetter,
      none: "No fields to generate getters for",
    },
    (_ctx, chosen) => (indent, unit) => chosen.map((f) => getterText(f, indent, unit)).join("\n\n"),
  );

export const generateCppSetters = (view: EditorView) =>
  run(
    view,
    {
      title: "Choose Fields to Generate Setters For",
      filter: needsSetter,
      none: "No fields to generate setters for",
    },
    (_ctx, chosen) => (indent, unit) => chosen.map((f) => setterText(f, indent, unit)).join("\n\n"),
  );

export const generateCppGettersAndSetters = (view: EditorView) =>
  run(
    view,
    {
      title: "Choose Fields to Generate Getters and Setters For",
      filter: needsAccessor,
      none: "No fields to generate getters and setters for",
    },
    (ctx, chosen) => (indent, unit) => {
      const taken = existingMembers(ctx.masked, ctx.rec);
      return chosen
        .flatMap((f) => [
          ...(needsGetter(f, taken) ? [getterText(f, indent, unit)] : []),
          ...(needsSetter(f, taken) ? [setterText(f, indent, unit)] : []),
        ])
        .join("\n\n");
    },
  );

export const generateCppEquality = (view: EditorView) =>
  run(
    view,
    { title: "Choose Fields to Include in operator==", filter: (f) => !isCallable(f), allowEmpty: true, none: "" },
    (ctx, chosen) => (indent, unit) => equalityText(ctx.rec, chosen, indent, unit),
    (chosen) => {
      if (!chosen.some((f) => f.array)) return;
      ensureInclude(view, "algorithm", /^#\s*include\s*<algorithm>/m);
      // Any of these declares std::begin and std::end.
      ensureInclude(
        view,
        "iterator",
        /^#\s*include\s*<(iterator|array|deque|forward_list|list|map|regex|set|span|string|string_view|unordered_map|unordered_set|vector)>/m,
      );
    },
  );

export const generateCppStreamOutput = (view: EditorView) =>
  run(
    view,
    { title: "Choose Fields to Include in operator<<", filter: isStreamable, allowEmpty: true, none: "" },
    (ctx, chosen) => (indent, unit) => streamText(ctx.rec, chosen, indent, unit),
    () => ensureInclude(view, "ostream", /^#\s*include\s*<(ostream|iostream|sstream|fstream)>/m),
  );

/**
 * Whether a C header holds C++ (`.h` files open as C): the record is a class, or the file uses
 * C++-only syntax.
 */
function looksLikeCpp(ctx: NonNullable<ReturnType<typeof context>>): boolean {
  return ctx.rec.kind === "class" || /\b(namespace|template\s*<|public\s*:|private\s*:|std::)/.test(ctx.masked);
}

/** Generate (⌘N) rows in a C++ class or struct. */
export function cppGenerateEntries(view: EditorView, language: string): GenerateEntry[] {
  const ctx = context(view);
  if (!ctx || (language === "c" && !looksLikeCpp(ctx))) return [];
  // Accessors with no field to write them for are shown greyed out, with the reason.
  const taken = existingMembers(ctx.masked, ctx.rec);
  const unless = (needs: (f: CppField, taken: Set<string>) => boolean, reason: string) =>
    ctx.fields.some((f) => needs(f, taken)) ? {} : { disabled: reason };
  return [
    {
      id: "cpp.generateConstructor",
      label: "Constructor…",
      icon: "symbol-constructor",
      run: () => generateCppConstructor(view),
    },
    {
      id: "cpp.generateGetter",
      label: "Getter…",
      icon: "field",
      run: () => generateCppGetters(view),
      ...unless(needsGetter, "No fields to generate getters for"),
    },
    {
      id: "cpp.generateSetter",
      label: "Setter…",
      icon: "field",
      run: () => generateCppSetters(view),
      ...unless(needsSetter, "No fields to generate setters for"),
    },
    {
      id: "cpp.generateGetterAndSetter",
      label: "Getter and Setter…",
      icon: "field",
      run: () => generateCppGettersAndSetters(view),
      ...unless(needsAccessor, "No fields to generate getters and setters for"),
    },
    { id: "cpp.generateEquality", label: "Equality Operators…", icon: "method", run: () => generateCppEquality(view) },
    {
      id: "cpp.generateStreamOutput",
      label: "Stream Output Operator…",
      icon: "method",
      run: () => generateCppStreamOutput(view),
    },
  ];
}
