/**
 * Inheritance line markers: which declarations of a document get an
 * "is implemented / overridden" (↓) or "implements / overrides" (↑) gutter
 * icon, from the language server's answers (implementation requests and the
 * type hierarchy). Pure; the gutter itself is `implementationGutter`.
 */
import type { Location, OutlineItem, SymbolKind } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { targetLabel } from "@/editor/lsp/files";
import { baseName, type SuperMethod } from "./structureNav";

export type MarkerKind = "implemented" | "overridden" | "implementing" | "overriding";

/** Settings › Gutter Icons groups: ↓ markers and ↑ markers. */
export type MarkerGroup = "inheritors" | "supers";

export const MARKER_ICONS: Record<MarkerKind, string> = {
  implemented: "gutter-implemented",
  overridden: "gutter-overridden",
  implementing: "gutter-implementing",
  overriding: "gutter-overriding",
};

export interface MarkerCandidate {
  /** Outline name (`eat(String)` with jdtls), matched against supertypes' members. */
  symbol: string;
  /** Bare name for titles. */
  name: string;
  /** 0-based line / UTF-16 col of the identifier. */
  line: number;
  col: number;
  method: boolean;
  /** Declared abstract: an interface / trait, a member of one, or marked `abstract`. */
  abstract: boolean;
  /** Can have implementations / overriders (asked with an implementation request). */
  inheritable: boolean;
  /** Can implement / override a supertype's method (looked up in the type hierarchy). */
  overriding: boolean;
  /** Identifier position of the enclosing type (methods). */
  owner: { line: number; col: number } | null;
  /**
   * Satisfies interfaces implicitly (Go): an implementation request on it answers the interfaces
   * a type satisfies, or the interface methods a method implements.
   */
  implicit?: boolean;
  /**
   * Rust (rust-analyzer has no type hierarchy): the ↑ marker comes from a go-to request at this
   * position: the trait of an `impl Trait for Type` (definition), a method of one (declaration).
   */
  superGoto?: { kind: "declaration" | "definition"; line: number; col: number };
}

export interface LineMarker {
  kind: MarkerKind;
  line: number;
  /** UTF-16 column of the declaration's identifier, the position implementation requests use. */
  col: number;
  /** A method (not a type): its implementations are methods, not classes. */
  method: boolean;
  /** Name of the declaration the marker is on. */
  name: string;
  targets: Location[];
  tooltip: string;
  /** Title of the targets chooser. */
  chooserTitle: string;
}

/** Types whose subtypes / implementations are worth a marker (not structs, enums: they cannot be extended). */
const INHERITABLE_TYPES = new Set<SymbolKind>(["class", "interface", "trait"]);
const ABSTRACT_TYPES = new Set<SymbolKind>(["interface", "trait"]);
/** Go declarations that can satisfy an interface: named types other than interfaces, and methods. */
const IMPLICIT_KINDS = new Set<SymbolKind>(["struct", "class", "method"]);
/** Types whose methods may implement or override a supertype's. */
const MEMBER_OWNERS = new Set<SymbolKind>(["class", "interface", "trait", "enum", "struct"]);

/** Modifiers that rule out implementations / overriders. */
const NOT_INHERITABLE = /\b(private|static|final)\b/;
const NOT_OVERRIDING = /\b(private|static)\b/;
const ABSTRACT = /\babstract\b/;
/** An interface method with a body (Java `default`). */
const DEFAULT = /\bdefault\b/;

/** The declaration's text before its identifier (annotations and modifiers included). */
function declarationPrefix(item: OutlineItem, lineText: (line: number) => string): string {
  const { start } = item.range;
  const at = item.selection_range.start;
  if (start.line > at.line) return lineText(at.line).slice(0, at.col);
  const lines: string[] = [];
  for (let l = start.line; l <= at.line && lines.length < 12; l++) {
    const text = lineText(l);
    lines.push(
      l === at.line
        ? text.slice(l === start.line ? start.col : 0, at.col)
        : l === start.line
          ? text.slice(start.col)
          : text,
    );
  }
  // Annotation arguments (`@Foo(final = …)`) are not modifiers.
  return lines.join(" ").replace(/@[\w.]+(\([^)]*\))?/g, " ");
}

/** Declarations that may get a marker, in document order. */
export function markerCandidates(
  outline: readonly OutlineItem[],
  lineText: (line: number) => string,
  options: { implicitInterfaces?: boolean; rustTraits?: boolean } = {},
): MarkerCandidate[] {
  const out: MarkerCandidate[] = [];
  const walk = (items: readonly OutlineItem[], parent: OutlineItem | null) => {
    for (const it of items) {
      const prefix = () => declarationPrefix(it, lineText);
      const at = it.selection_range.start;
      // Rust: an `impl Trait for Type` block and its methods implement the trait; an inherent
      // `impl Type` gets nothing.
      if (options.rustTraits && RUST_IMPL.test(it.name)) {
        const header = rustImplHeader(lineText(at.line));
        if (header?.trait) {
          const goto = (kind: "declaration" | "definition", line: number, col: number) => ({ kind, line, col });
          out.push({
            symbol: it.name,
            name: header.type,
            line: at.line,
            col: at.col,
            method: false,
            abstract: false,
            inheritable: false,
            overriding: false,
            owner: null,
            superGoto: goto("definition", at.line, header.trait.col),
          });
          for (const m of it.children) {
            if (m.kind !== "method" && m.kind !== "function") continue;
            const mat = m.selection_range.start;
            out.push({
              symbol: m.name,
              name: m.name,
              line: mat.line,
              col: mat.col,
              method: true,
              abstract: false,
              inheritable: false,
              overriding: false,
              owner: at,
              superGoto: goto("declaration", mat.line, mat.col),
            });
          }
        }
        continue;
      }
      // Go: named types and their methods (`(*Square).Area`, outside the type) only satisfy
      // interfaces; nothing extends them.
      if (options.implicitInterfaces && !parent && IMPLICIT_KINDS.has(it.kind)) {
        out.push({
          symbol: it.name,
          name: it.name.replace(/^\([^)]*\)\./, ""),
          line: at.line,
          col: at.col,
          method: it.kind === "method",
          abstract: false,
          inheritable: false,
          overriding: false,
          owner: null,
          implicit: true,
        });
        continue;
      }
      if (INHERITABLE_TYPES.has(it.kind)) {
        const p = prefix();
        out.push({
          symbol: it.name,
          name: baseName(it.name),
          line: at.line,
          col: at.col,
          method: false,
          abstract: ABSTRACT_TYPES.has(it.kind) || ABSTRACT.test(p),
          inheritable: !NOT_INHERITABLE.test(p),
          overriding: false,
          owner: null,
        });
      } else if (
        (it.kind === "method" || (options.rustTraits && it.kind === "function")) &&
        parent &&
        MEMBER_OWNERS.has(parent.kind)
      ) {
        const p = prefix();
        const inParent = ABSTRACT_TYPES.has(parent.kind);
        // Rust: a trait method is required unless it has a body (`fn f(&self);`).
        const rust = options.rustTraits === true;
        out.push({
          symbol: it.name,
          name: baseName(it.name),
          line: at.line,
          col: at.col,
          method: true,
          abstract: rust ? inParent && rustBodyless(it, lineText) : (inParent && !DEFAULT.test(p)) || ABSTRACT.test(p),
          inheritable: INHERITABLE_TYPES.has(parent.kind) && !NOT_INHERITABLE.test(p),
          overriding: !rust && !NOT_OVERRIDING.test(p),
          owner: parent.selection_range.start,
        });
      }
      if (it.children.length) walk(it.children, it);
    }
  };
  walk(outline, null);
  return out.sort((a, b) => a.line - b.line || a.col - b.col);
}

export const candidateKey = (c: MarkerCandidate) => `${c.line}:${c.col}:${c.symbol}`;

/** rust-analyzer names an impl block `impl Trait for Type` (an object symbol). */
const RUST_IMPL = /^impl\b/;

/** A Rust item whose declaration ends with `;`: a trait method without a default body. */
function rustBodyless(item: OutlineItem, lineText: (line: number) => string): boolean {
  const { end } = item.range;
  return lineText(end.line)[end.col - 1] === ";";
}

/** Index after the `<...>` that opens at `from` (`->` does not close one); `from` when there is none. */
function skipAngles(text: string, from: number): number {
  if (text[from] !== "<") return from;
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "<") depth++;
    else if (text[i] === ">" && text[i - 1] !== "-" && --depth === 0) return i + 1;
  }
  return from;
}

const RUST_IDENT = /[\p{L}_][\p{L}\p{N}_]*/gu;

/**
 * The header of a Rust `impl` on one line: the trait's last path segment (where go-to-definition
 * lands; null for an inherent impl) and the name of the implementing type. Null when the line holds
 * no impl header.
 */
export function rustImplHeader(text: string): { trait: { name: string; col: number } | null; type: string } | null {
  const impl = /\bimpl\b/.exec(text);
  if (!impl) return null;
  let start = skipAngles(text, impl.index + 4 + (/^\s*/.exec(text.slice(impl.index + 4))?.[0].length ?? 0));
  start += /^[\s!]*/.exec(text.slice(start))![0].length;
  // The first `for` outside brackets splits the trait from the type.
  let depth = 0;
  let split = -1;
  for (let i = start; i < text.length && split < 0; i++) {
    const c = text[i]!;
    if ("<([".includes(c)) depth++;
    else if (">)]".includes(c) && text[i - 1] !== "-") depth--;
    else if (c === "{") break;
    else if (depth === 0 && /^\s+for\s/.test(text.slice(i, i + 5))) split = i;
  }
  const typeText = text.slice(split < 0 ? start : split).replace(/^\s+for\s+/, "");
  const type = typeText.replace(/\s*(\{.*|\bwhere\b.*)$/, "").replace(/^(?:&\s*(?:'\w+\s+)?(?:mut\s+)?|dyn\s+)+/, "");
  const typeName = [...type.replace(/<.*$/, "").matchAll(RUST_IDENT)].pop()?.[0] ?? type.trim();
  if (split < 0) return { trait: null, type: typeName };
  const path = text.slice(start, split).replace(/<[^]*$/, "");
  const last = [...path.matchAll(RUST_IDENT)].pop();
  if (!last) return null;
  return { trait: { name: last[0], col: start + last.index }, type: typeName };
}

/** Whether the Rust trait function at `target` has no body: its signature ends with `;` before any `{`. */
export function isRequiredRustFn(lines: readonly string[] | null | undefined, target: Location): boolean {
  if (!lines) return false;
  let depth = 0;
  for (let l = target.range.start.line; l < Math.min(lines.length, target.range.start.line + 12); l++) {
    const text = lines[l] ?? "";
    for (let i = l === target.range.start.line ? target.range.start.col : 0; i < text.length; i++) {
      const c = text[i]!;
      if ("([".includes(c)) depth++;
      else if (")]".includes(c)) depth--;
      else if (depth === 0 && c === ";") return true;
      else if (depth === 0 && c === "{") return false;
    }
  }
  return false;
}

/** Servers answer an implementation request on a declaration with the declaration itself too. */
export function withoutSelf(path: string, c: MarkerCandidate, targets: readonly Location[]): Location[] {
  return targets.filter((t) => !(t.path === path && t.range.start.line === c.line));
}

const TYPE_DECLARATION =
  /\b(?:class|interface|trait|object|struct|enum|record|impl)\s+([\p{L}_$][\p{L}\p{N}_$]*)|^\s*type\s+([\p{L}_][\p{L}\p{N}_]*)(?:\[[^\]]*\])?\s+(?:interface|struct)\b/u;
/** A Go method's receiver type: `func (s *Square) Area()`. */
const GO_RECEIVER = /^\s*func\s*\(\s*(?:[\p{L}_][\p{L}\p{N}_]*\s+)?\*?\s*([\p{L}_][\p{L}\p{N}_]*)/u;

const FENCES = [`"""`, `'''`];

/** Code of a line without comments, strings and docstring text; null for a line with no code. */
type CodeLine = string | null;

/**
 * Name of the type a target sits in (the nearest type declaration above it whose body is still
 * open at the target); null without one.
 * Text heuristic: docstrings (`"""` / `'''` fences) and line comments (`#`, `//`, `*`…) cannot
 * declare a type, so "the base class does all that is needed" in a comment is not one.
 */
export function enclosingType(lines: readonly string[] | null | undefined, target: Location): string | null {
  if (!lines) return null;
  const targetLine = lines[target.range.start.line] ?? "";
  const receiver = GO_RECEIVER.exec(targetLine)?.[1];
  if (receiver) return receiver;
  const from = Math.max(0, target.range.start.line - 2000);
  const code: CodeLine[] = [];
  const declarations: { line: number; end: number; name: string; braced?: boolean }[] = [];
  let fence: string | null = null;
  for (let l = from; l < target.range.start.line; l++) {
    const line = lines[l] ?? "";
    code.push(null);
    if (fence) {
      if ((line.split(fence).length - 1) % 2 === 1) fence = null;
      continue;
    }
    // Comments first: a `#`/`//` line cannot open a docstring fence either.
    const text = line.replace(/(^|\s)(#|\/\/).*$/, "$1");
    if (!text.trim()) continue;
    const opened = FENCES.find((f) => (text.split(f).length - 1) % 2 === 1);
    if (opened) {
      fence = opened;
      continue;
    }
    // A single-line docstring (fences open and close on the line) is text too.
    if (FENCES.some((f) => text.includes(f)) || /^\s*(\*|\/\*)/.test(line)) continue;
    code[l - from] = text;
    // `impl<T> Trait for Type<T>` holds the methods of `Type`, whatever its generics and `where` lines.
    const impl = /^\s*(?:unsafe\s+)?impl\b/.test(text) ? rustImplHeader(text) : null;
    const m = impl ? null : TYPE_DECLARATION.exec(text);
    if (impl) declarations.push({ line: l - from, end: text.indexOf("impl") + 4, name: impl.type, braced: true });
    else if (m) declarations.push({ line: l - from, end: m.index + m[0].length, name: (m[1] ?? m[2])! });
  }
  code.push(targetLine);
  const col = target.range.start.col;
  for (const d of declarations.reverse()) if (bodyHolds(code, d.line, d.end, col, d.braced)) return d.name;
  return null;
}

const STRING_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;

/**
 * Whether the body of the declaration on `code[line]` (ending at `end`) is still open at `col`
 * of the last entry of `code` (the target's line): braces when the body opens with one on the
 * declaration's line or the next (Allman style), else indentation (Python, Ruby, a declaration
 * without a body).
 */
function bodyHolds(code: readonly CodeLine[], line: number, end: number, col: number, forceBraced = false): boolean {
  const last = code.length - 1;
  const next = code.findIndex((c, i) => i > line && i < last && c !== null);
  const braced = forceBraced || code[line]!.slice(end).includes("{") || (next > 0 && /^\s*\{/.test(code[next]!));
  if (braced) {
    let depth = 0;
    let opened = false;
    for (let i = line; i <= last; i++) {
      const text = (i === line ? code[i]!.slice(end) : i === last ? code[i]!.slice(0, col) : code[i]) ?? "";
      for (const c of text.replace(STRING_LITERAL, "")) {
        if (c === "{") {
          depth++;
          opened = true;
        } else if (c === "}" && --depth === 0 && opened) return false;
      }
    }
    return depth > 0;
  }
  const indent = (s: string) => s.length - s.trimStart().length;
  const own = indent(code[line]!);
  for (let i = line + 1; i < code.length; i++) {
    const text = code[i];
    // A wrapped header (`) : Base {`) continues the declaration.
    if (text?.trim() && indent(text) <= own && !/^\s*[)\]]/.test(text)) return false;
  }
  return true;
}

/** Name of the type a target sits in: the type declaration around it, else the file name. */
export function enclosingTypeName(lines: readonly string[] | null | undefined, target: Location): string {
  const found = enclosingType(lines, target);
  if (found) return found;
  const file = target.path.split(/[\\/]/).pop() ?? target.path;
  return file.replace(/\.[^.]+$/, "");
}

/** Display name of a target: the type itself for type markers, the type around it for methods. */
export function targetName(lines: readonly string[] | null | undefined, target: Location, method: boolean): string {
  if (!method) {
    const name = targetLabel(lines?.[target.range.start.line] ?? "", target.range.start.col);
    if (name) return name;
  }
  return enclosingTypeName(lines, target);
}

const MAX_NAMES = 8;

function nameList(names: readonly string[]): string {
  const unique = [...new Set(names)].sort((a, b) => a.localeCompare(b));
  const shown = unique.slice(0, MAX_NAMES).join(", ");
  return unique.length > MAX_NAMES ? tx`${shown} and ${unique.length - MAX_NAMES} more` : shown;
}

/** ↓ marker of `c` from its implementations (self excluded already); null without any. */
export function inheritorsMarker(
  c: MarkerCandidate,
  targets: readonly Location[],
  files: ReadonlyMap<string, string[] | null>,
): LineMarker | null {
  if (!targets.length) return null;
  const kind: MarkerKind = c.abstract ? "implemented" : "overridden";
  const names = nameList(targets.map((t) => targetName(files.get(t.path), t, c.method)));
  const n = targets.length;
  let tooltip: string;
  let chooserTitle: string;
  if (!c.method) {
    tooltip = c.abstract ? tx`Is implemented by ${names}` : tx`Is subclassed by ${names}`;
    chooserTitle = c.abstract
      ? tx`Choose Implementation of ${c.name} (${n} found)`
      : tx`Choose Subclass of ${c.name} (${n} found)`;
  } else {
    tooltip = c.abstract ? tx`Is implemented in ${names}` : tx`Is overridden in ${names}`;
    chooserTitle = c.abstract
      ? tx`Choose Implementation of ${c.name} (${n} found)`
      : tx`Choose Overriding Method of ${c.name} (${n} found)`;
  }
  return {
    kind,
    line: c.line,
    col: c.col,
    method: c.method,
    name: c.name,
    targets: [...targets],
    tooltip,
    chooserTitle,
  };
}

/** ↑ marker of a Go type or method (Rust impl block) from the interfaces (traits) it satisfies; null without any. */
export function implementsMarker(
  c: MarkerCandidate,
  targets: readonly Location[],
  files: ReadonlyMap<string, string[] | null>,
): LineMarker | null {
  if (!targets.length) return null;
  const names = nameList(targets.map((t) => targetName(files.get(t.path), t, c.method)));
  const n = targets.length;
  return {
    kind: "implementing",
    line: c.line,
    col: c.col,
    method: c.method,
    name: c.name,
    targets: [...targets],
    tooltip: c.method ? tx`Implements method in ${names}` : tx`Implements ${names}`,
    chooserTitle: c.method
      ? tx`Choose Super Method of ${c.name} (${n} found)`
      : tx`Choose Implemented Interface of ${c.name} (${n} found)`,
  };
}

/**
 * ↑ marker of a Rust `impl Trait for Type` block, or of one of its methods: "Implements" the trait
 * (method), or "Overrides" a trait method that has a default body.
 */
export function rustSupersMarker(
  c: MarkerCandidate,
  targets: readonly Location[],
  files: ReadonlyMap<string, string[] | null>,
): LineMarker | null {
  if (!c.method) return implementsMarker(c, targets, files);
  if (!targets.length) return null;
  const implementing = targets.some((t) => isRequiredRustFn(files.get(t.path), t));
  const owners = nameList(targets.map((t) => targetName(files.get(t.path), t, true)));
  return {
    kind: implementing ? "implementing" : "overriding",
    line: c.line,
    col: c.col,
    method: true,
    name: c.name,
    targets: [...targets],
    tooltip: implementing ? tx`Implements method in ${owners}` : tx`Overrides method in ${owners}`,
    chooserTitle: tx`Choose Super Method of ${c.name} (${targets.length} found)`,
  };
}

/** Whether a super method is abstract: declared in an interface / trait, or marked `abstract`. */
export function isAbstractSuper(s: SuperMethod, files: ReadonlyMap<string, string[] | null>): boolean {
  const lines = files.get(s.location.path);
  const prefix = lines ? declarationPrefix(s.method, (l) => lines[l] ?? "") : "";
  return (ABSTRACT_TYPES.has(s.owner.kind) && !DEFAULT.test(prefix)) || ABSTRACT.test(prefix);
}

/** ↑ marker of method `c` from its super methods; null without any. */
export function supersMarker(
  c: MarkerCandidate,
  supers: readonly SuperMethod[],
  files: ReadonlyMap<string, string[] | null>,
): LineMarker | null {
  if (!supers.length) return null;
  // Implementing wins when one of several super methods is abstract, as an interface method would.
  const implementing = supers.some((s) => isAbstractSuper(s, files));
  const owners = nameList(supers.map((s) => baseName(s.owner.name)));
  return {
    kind: implementing ? "implementing" : "overriding",
    line: c.line,
    col: c.col,
    method: true,
    name: c.name,
    targets: supers.map((s) => s.location),
    tooltip: implementing ? tx`Implements method in ${owners}` : tx`Overrides method in ${owners}`,
    chooserTitle: tx`Choose Super Method of ${c.name} (${supers.length} found)`,
  };
}
