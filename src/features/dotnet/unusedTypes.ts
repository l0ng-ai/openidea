/**
 * Rider's "Class is never used" for C#: a class, struct, interface or enum no code outside itself
 * refers to is shown as unused (the scheme's Unused symbol colour, with a weak warning). Roslyn
 * reports unused private members only; types are checked here with the project-wide references
 * query of Find Usages: the narrower query of the usages count can miss references, and a "never
 * used" warning must not rest on it.
 *
 * The rules are conservative, as a warning must not be wrong: a type counts as used unless nothing
 * could use it without a reference the search sees (the inspection's description lists them).
 *
 * Cost: only editors on screen are checked, one at a time across all editors and one request at a
 * time, after a quiet spell, at most {@link MAX_SEARCHES} searches per {@link PAUSE}; requests the
 * user waits for go first and cancel the search in flight. Verdicts are kept per type and dropped
 * only when a change could alter them: an edit drops the verdicts of the names on the lines it
 * touches (a usage is added or removed only there), and the "unused" ones when it touches a
 * comment, a multi-line string, a preprocessor directive or a `using` directive, which can reveal a
 * usage elsewhere, as do a project file, a rename across files, a change on disk or the server's
 * reload. A "used" verdict outlives such changes: one gone stale only hides a warning, and it is
 * asked again after {@link USED_TTL}. Verdicts of closed files are kept too, for the last
 * {@link MAX_CACHED_FILES} files checked.
 */
import { Channel } from "@tauri-apps/api/core";
import type { ChangeSet, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { Diagnostic, DocId, Location, Pos, References } from "@/bindings";
import { editorsFor, onEditorEvent, shownAgain, useEditorRegistry } from "@/editor/api";
import { onServerSettled, serverBusy } from "@/editor/lsp/availability";
import { inForeground, onForeground } from "@/editor/lsp/foreground";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { debounce, docOf, lspRequest } from "@/editor/lsp/lsp";
import { posToOffset } from "@/editor/lsp/positions";
import { tx } from "@/platform/i18n";
import {
  CSHARP_UNUSED_TYPES_INSPECTION,
  CSHARP_UNUSED_TYPES_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import {
  call,
  commands,
  nextRequestId,
  onIdeEvent,
  type OutlineItem,
  type RequestId,
  type SymbolKind,
} from "@/platform/ipc";
import { dirname, samePath } from "@/platform/project";
import { streamSearch } from "@/platform/textSearch";

const SOURCE = CSHARP_UNUSED_TYPES_PRODUCER;
const DELAY = 1500;
/** The C# servers (`languages/csharp.toml`): no pass starts while one is starting or busy. */
const SERVERS = ["roslyn-language-server", "csharp-ls"];

/** Turned off in the inspection profile: no Find Usages is run, and nothing is reported. */
const enabled = () => inspectionProfile()[CSHARP_UNUSED_TYPES_INSPECTION]?.enabled !== false;

type TypeKind = "class" | "struct" | "interface" | "enum";

const MESSAGES: Record<TypeKind, (name: string) => string> = {
  class: (name) => tx`Class '${name}' is never used`,
  struct: (name) => tx`Struct '${name}' is never used`,
  interface: (name) => tx`Interface '${name}' is never used`,
  enum: (name) => tx`Enum '${name}' is never used`,
};

const isTypeKind = (kind: SymbolKind): kind is TypeKind => Object.hasOwn(MESSAGES, kind);

export interface TypeDeclaration {
  /** The bare identifier: the outline names a generic type with its parameters (`Repo<T>`). */
  name: string;
  kind: TypeKind;
  /** Where the name is (0-based line, UTF-16 column). */
  line: number;
  col: number;
  endCol: number;
  /** The whole declaration, its attributes included. */
  range: { start: Pos; end: Pos };
  /** The names of the attributes before the declaration (see {@link attributeNames}). */
  attributes: string[];
  /** What is between the attributes and the name, comments left out: `public sealed class`. */
  modifiers: string;
  /** What is between the name and the body: type parameters, primary constructor, base list. */
  tail: string;
  /** Offsets of the body (`{ … }`, or `;` of a record without one). */
  bodyFrom: number;
  to: number;
  /** Visible outside its assembly: public or protected, and so is every type it is nested in. */
  exported: boolean;
}

const IDENTIFIER_AT = /[\p{L}_][\p{L}\p{N}_]*/u;
const COMMENTS = /\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

/** The type declarations of an outline, nested ones included. */
export function typeDeclarations(items: readonly OutlineItem[], text: Text): TypeDeclaration[] {
  const out: TypeDeclaration[] = [];
  const walk = (list: readonly OutlineItem[], outerExported: boolean) => {
    for (const it of list) {
      let exported = outerExported;
      if (isTypeKind(it.kind)) {
        const from = posToOffset(text, it.range.start);
        const to = posToOffset(text, it.range.end);
        const nameFrom = posToOffset(text, it.selection_range.start);
        const nameTo = posToOffset(text, it.selection_range.end);
        const open = text.sliceString(nameTo, to).search(/[{;]/);
        const bodyFrom = open < 0 ? to : nameTo + open;
        const { sections, rest } = leadingSections(text.sliceString(from, nameFrom));
        const modifiers = rest.replace(COMMENTS, " ");
        exported &&= /\b(?:public|protected)\b/.test(modifiers) && !/\bprivate\s+protected\b/.test(modifiers);
        out.push({
          name: IDENTIFIER_AT.exec(text.sliceString(nameFrom, nameTo))?.[0] ?? it.name.replace(/<[\s\S]*$/, ""),
          kind: it.kind,
          line: it.selection_range.start.line,
          col: it.selection_range.start.col,
          endCol: it.selection_range.end.col,
          range: it.range,
          attributes: sections.flatMap(attributeNames),
          modifiers,
          tail: text.sliceString(nameTo, bodyFrom),
          bodyFrom,
          to,
          exported,
        });
      }
      if (it.children.length) walk(it.children, exported);
    }
  };
  walk(items, true);
  return out;
}

/** Type attributes that only describe the type: one of these alone leaves it checked. */
const DESCRIPTIVE_ATTRIBUTES = new Set([
  "Obsolete",
  "Flags",
  "Description",
  "DisplayName",
  "Category",
  "Browsable",
  "EditorBrowsable",
  "DebuggerDisplay",
  "DebuggerStepThrough",
  "DebuggerNonUserCode",
  "DebuggerTypeProxy",
  "ExcludeFromCodeCoverage",
  "SuppressMessage",
  "GeneratedCode",
  "CompilerGenerated",
  "StructLayout",
  "SkipLocalsInit",
  "CLSCompliant",
  "Experimental",
  "StackTraceHidden",
  "DefaultMember",
  "Pure",
]);
/**
 * Member attributes of code a framework calls or fills by itself: tests (NUnit, xUnit, MSTest,
 * Unity), benchmarks, serialized members (System.Text.Json, Newtonsoft, DataContract, XML,
 * protobuf-net, MessagePack, MongoDB, Unity) and methods Unity or the runtime run.
 */
const IMPLICIT_MEMBER_ATTRIBUTES = new Set([
  "Test",
  "TestCase",
  "TestCaseSource",
  "TestMethod",
  "DataTestMethod",
  "UnityTest",
  "Benchmark",
  "JsonProperty",
  "JsonPropertyName",
  "JsonInclude",
  "JsonConstructor",
  "JsonExtensionData",
  "DataMember",
  "XmlElement",
  "XmlAttribute",
  "XmlArray",
  "XmlText",
  "ProtoMember",
  "Key",
  "BsonElement",
  "BsonId",
  "SerializeField",
  "SerializeReference",
  "RuntimeInitializeOnLoadMethod",
  "InitializeOnLoadMethod",
  "MenuItem",
  "ModuleInitializer",
]);
/** xUnit's `[Fact]` and `[Theory]`, and the attributes packages and projects derive from them: `[WpfFact]`. */
const XUNIT_TEST = /^(?:[A-Z]\w*)?(?:Fact|Theory)$/;
/**
 * Base types whose subtypes a framework instantiates or finds by assembly scanning: ASP.NET Core,
 * SignalR, hosted services, AutoMapper, MediatR, FluentValidation, EF Core and its design-time
 * tools, Quartz, MassTransit, NServiceBus, Orleans, System.Text.Json and Newtonsoft converters,
 * Blazor, Razor Pages, tag helpers and view components, Unity; attribute classes too.
 */
const IMPLICIT_BASE = new RegExp(
  `\\b(?:${[
    "ControllerBase",
    "Controller",
    "Hub",
    "BackgroundService",
    "IHostedService",
    "IHostedLifecycleService",
    "IMiddleware",
    "Profile",
    "IRequestHandler",
    "INotificationHandler",
    "IPipelineBehavior",
    "IStreamRequestHandler",
    "AbstractValidator",
    "IEntityTypeConfiguration",
    "IDesignTimeDbContextFactory",
    "\\w*DbContext",
    "Migration",
    "IJob",
    "IConsumer",
    "IHandleMessages",
    "Grain",
    "JsonConverter",
    "\\w*ComponentBase",
    "TagHelper",
    "ViewComponent",
    "PageModel",
    "MonoBehaviour",
    "NetworkBehaviour",
    "ScriptableObject",
    "StateMachineBehaviour",
    "EditorWindow",
    "Editor",
    "PropertyDrawer",
    "ScriptedImporter",
    "AssetPostprocessor",
    "PlayableAsset",
    "PlayableBehaviour",
    "\\w*Attribute",
  ].join("|")})\\b`,
);
/** An entry point, and the `Invoke`/`InvokeAsync(HttpContext …)` of conventional ASP.NET Core middleware. */
const IMPLICIT_MEMBER =
  /\bstatic\s+(?:async\s+)?[\w<>]+\s+Main\s*\(|\bpublic\s+(?:async\s+)?[\w.<>]+\s+Invoke(?:Async)?\s*\(\s*(?:[\w.]+\.)?HttpContext\b/;

/**
 * Where the string or character literal that opens at `i` ends (its last quote): escapes, verbatim
 * (`@"a\"`, `""` inside) and raw (`"""…"""`) strings included; the end of `s` when it does not end.
 */
function literalEnd(s: string, i: number): number {
  const quote = s[i]!;
  if (s.startsWith('"""', i)) {
    let n = 3;
    while (s[i + n] === '"') n++;
    const close = s.indexOf('"'.repeat(n), i + n);
    return close < 0 ? s.length : close + n - 1;
  }
  let verbatim = false;
  for (let j = i - 1; j >= 0 && (s[j] === "@" || s[j] === "$"); j--) verbatim ||= s[j] === "@";
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === "\\" && !verbatim) j++;
    else if (s[j] === quote) {
      if (!verbatim || s[j + 1] !== quote) return j;
      j++;
    }
  }
  return s.length;
}

/**
 * Where the attribute section that opens at `from` (`[`) ends (after its `]`), strings and nested
 * brackets (`new[] { … }`) skipped; `-1` when it does not end.
 */
function sectionEnd(s: string, from: number): number {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'") i = literalEnd(s, i);
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * The attribute names of a section (`[Serializable, Xunit.Fact]`, `[type: Foo(1)]`), without their
 * namespace and `Attribute` suffix.
 */
export function attributeNames(section: string): string[] {
  const inner = section.slice(1, -1).replace(/^\s*\w+\s*:(?!:)/, "");
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c === '"' || c === "'") i = literalEnd(inner, i);
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts.flatMap((part) => {
    const name = /^\s*(?:global::)?([\w.]+)/.exec(part)?.[1]?.split(".").at(-1);
    return name ? [name.length > 9 ? name.replace(/Attribute$/, "") : name] : [];
  });
}

/** The attribute sections that open a declaration, in order, and what follows them. */
function leadingSections(head: string): { sections: string[]; rest: string } {
  const sections: string[] = [];
  let i = 0;
  for (;;) {
    while (i < head.length && /\s/.test(head[i]!)) i++;
    // Doc comments, comments and preprocessor directives: csharp-ls starts the range where the
    // previous declaration ends, so `#region` or `#pragma` lines may come before the attributes.
    if (head.startsWith("//", i) || head[i] === "#") {
      const eol = head.indexOf("\n", i);
      i = eol < 0 ? head.length : eol;
      continue;
    }
    if (head.startsWith("/*", i)) {
      const close = head.indexOf("*/", i + 2);
      i = close < 0 ? head.length : close + 2;
      continue;
    }
    const end = head[i] === "[" ? sectionEnd(head, i) : -1;
    if (end < 0) return { sections, rest: head.slice(i) };
    sections.push(head.slice(i, end));
    i = end;
  }
}

/** The names of the attributes on the members of a body: sections that start a line. */
function memberAttributeNames(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/^[ \t]*\[/gm)) {
    const from = m.index + m[0].length - 1;
    const end = sectionEnd(body, from);
    if (end > 0) out.push(...attributeNames(body.slice(from, end)));
  }
  return out;
}

/** Whether `word` stands at `i` of `s` as a whole word. */
const keywordAt = (s: string, i: number, word: string) =>
  s.startsWith(word, i) && !/\w/.test(s[i - 1] ?? "") && !/\w/.test(s[i + word.length] ?? "");

/**
 * Where the base list of a declaration's tail starts (its `:`), past the type parameters and the
 * primary constructor (whose attributes may hold a `:`), before the constraints; `-1` without one.
 */
function baseListStart(tail: string): number {
  let depth = 0;
  for (let i = 0; i < tail.length; i++) {
    const c = tail[i]!;
    if (c === '"' || c === "'") i = literalEnd(tail, i);
    else if ("(<[".includes(c)) depth++;
    else if (")>]".includes(c)) depth--;
    else if (depth === 0 && c === ":") return i;
    // Constraints follow the base list: a `:` after `where` is a constraint's.
    else if (depth === 0 && keywordAt(tail, i, "where")) return -1;
  }
  return -1;
}

/** The names of the types a declaration derives from or implements, without namespaces and type arguments. */
export function baseTypes(tail: string): string[] {
  const colon = baseListStart(tail);
  if (colon < 0) return [];
  const list = tail.slice(colon + 1);
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  const take = (to: number) => {
    const name = /([\p{L}_][\p{L}\p{N}_]*)\s*(?:<[\s\S]*)?$/u.exec(list.slice(start, to).trim())?.[1];
    if (name) out.push(name);
  };
  for (let i = 0; i < list.length; i++) {
    const c = list[i]!;
    if ("(<[".includes(c)) depth++;
    else if (")>]".includes(c)) depth--;
    else if (depth === 0 && c === ",") {
      take(i);
      start = i + 1;
    } else if (depth === 0 && keywordAt(list, i, "where")) {
      take(i);
      return out;
    }
  }
  take(list.length);
  return out;
}

/**
 * Whether the type is used without a reference in code, so it is never reported. Only the first
 * rule depends on the project: with `library` false, the answer follows from the text alone.
 */
export function usedImplicitly(t: TypeDeclaration, text: Text, library: boolean): boolean {
  if (library && t.exported) return true;
  if (/\b(?:partial|static)\b/.test(t.modifiers)) return true;
  if (t.name === "Program" || t.name === "Startup" || (t.kind === "class" && t.name.endsWith("Controller")))
    return true;
  if (t.attributes.some((a) => !DESCRIPTIVE_ATTRIBUTES.has(a))) return true;
  const colon = baseListStart(t.tail);
  if (colon >= 0 && IMPLICIT_BASE.test(t.tail.slice(colon))) return true;
  const body = text.sliceString(t.bodyFrom, t.to);
  return (
    IMPLICIT_MEMBER.test(body) ||
    memberAttributeNames(body).some((a) => IMPLICIT_MEMBER_ATTRIBUTES.has(a) || XUNIT_TEST.test(a))
  );
}

/**
 * Whether a project file builds an application or a test project, whose public types no code
 * outside the solution uses; anything else (a library, a Unity assembly, an unknown project) may be
 * used from outside.
 */
export function isApplicationProject(project: string): boolean {
  return (
    /<OutputType>\s*(?:Win)?Exe\s*<\/OutputType>/i.test(project) ||
    /<Project\b[^>]*\bSdk\s*=\s*["']Microsoft\.NET\.Sdk\.(?:Web|Worker|BlazorWebAssembly)["']/i.test(project) ||
    /<IsTestProject>\s*true\s*<\/IsTestProject>/i.test(project) ||
    /<PackageReference\b[^>]*\bInclude\s*=\s*["'](?:Microsoft\.NET\.Test\.Sdk|xunit(?:\.v3)?|NUnit|MSTest(?:\.TestFramework)?)["']/i.test(
      project,
    )
  );
}

const before = (a: Pos, b: Pos) => a.line < b.line || (a.line === b.line && a.col < b.col);

/** Whether a reference is outside the type's own declaration (its own members don't use it). */
export const outside = (path: string, t: TypeDeclaration) => (l: Location) =>
  !samePath(l.path, path) || before(l.range.start, t.range.start) || !before(l.range.start, t.range.end);

/** `unknown`: the search may have missed usages (still indexing, too many files), so nothing is said. */
export type Verdict = "used" | "unused" | "unknown";

export function referencesVerdict(refs: References, path: string, t: TypeDeclaration): Verdict {
  if (refs.incomplete) return "unknown";
  return refs.locations.some(outside(path, t)) ? "used" : "unused";
}

export function unusedDiagnostic(t: TypeDeclaration): Diagnostic {
  return {
    range: { start: { line: t.line, col: t.col }, end: { line: t.line, col: t.endCol } },
    severity: "info",
    message: MESSAGES[t.kind](t.name),
    source: "C#",
    code: null,
    unnecessary: true,
  };
}

/**
 * The open editors of each path: a file's diagnostics are cleared when its last editor closes
 * (another split may still show it).
 */
export class PathViews<V> {
  private views = new Map<string, Set<V>>();
  add(path: string, view: V) {
    let set = this.views.get(path);
    if (!set) this.views.set(path, (set = new Set()));
    set.add(view);
  }
  /** Whether `view` was the path's last editor. */
  remove(path: string, view: V): boolean {
    const set = this.views.get(path);
    if (!set?.delete(view)) return false;
    if (set.size) return false;
    this.views.delete(path);
    return true;
  }
  of(path: string): ReadonlySet<V> {
    return this.views.get(path) ?? new Set();
  }
  paths(): string[] {
    return [...this.views.keys()];
  }
}

/**
 * Files that name types the C# references don't see: markup compiled into the assembly, MSBuild
 * files (`UsingTask`), configuration naming types loaded through reflection, and the other .NET
 * languages of the solution.
 */
const MENTION_EXTENSIONS = [
  "cshtml",
  "razor",
  "xaml",
  "axaml",
  "json",
  "xml",
  "config",
  "props",
  "targets",
  "fs",
  "vb",
];
const MENTION_MASK = MENTION_EXTENSIONS.map((e) => `*.${e}`).join(",");
const MENTION_FILE = new RegExp(`\\.(?:${MENTION_EXTENSIONS.join("|")})$`, "i");

/**
 * A C# string literal on one line that holds `name` as a word: `Type.GetType("App.Plugin")`. It
 * also matches code between two literals of a line (`"a" + Plugin + "b"`), which only counts the
 * type as used.
 */
export const stringMention = (name: string) => `"[^"\\r\\n]*\\b${name}\\b[^"\\r\\n]*"`;

/**
 * Reflection that finds types by what they derive from or implement: `typeof(IPlugin).IsAssignableFrom(t)`,
 * `t.IsSubclassOf(typeof(Base))`, `GetInterfaces()`, Scrutor's and Autofac's `AssignableTo<IService>()`,
 * Castle Windsor's `BasedOn<IController>()`.
 */
const SCAN_FILTERS =
  "IsAssignableFrom|IsAssignableTo|IsSubclassOf|IsInstanceOfType|GetInterfaces?|AssignableTo\\w*|BasedOn|ImplementationsOf";
/** Registration of every class of an assembly, whatever it derives from: Scrutor's `AddClasses()`, Autofac's `RegisterAssemblyTypes`. */
const SCAN_ALL = "\\.AddClasses\\(\\s*(?:publicOnly\\s*:\\s*)?(?:true|false)?\\s*\\)|\\bRegisterAssemblyTypes\\b";

/**
 * What in C# code may use a type without a reference: its name in a string literal, or one of its
 * bases on a line that finds types by their base through reflection (assembly scanning).
 */
export function codeMention(name: string, bases: readonly string[]): string {
  const patterns = [stringMention(name)];
  if (bases.length) {
    const base = `\\b(?:${bases.join("|")})\\b`;
    const filter = `\\b(?:${SCAN_FILTERS})\\b`;
    patterns.push(`${filter}[^\\r\\n]*${base}`, `${base}[^\\r\\n]*${filter}`);
  }
  return patterns.join("|");
}

/** Whether code registers every class it finds in an assembly, so that any class may be used without a reference. */
export const scanAll = new RegExp(SCAN_ALL);

/** Whether a declaration is a class a container may create: not abstract, not static. */
const instantiable = (t: TypeDeclaration) => t.kind === "class" && !/\b(?:abstract|static)\b/.test(t.modifiers);

/**
 * Whether a file is build output (`bin/`, `obj/`): every build and restore rewrites it
 * (`AssemblyInfo.cs`, `*.nuget.g.props`, `project.assets.json`), the text searches skip it, and what
 * it holds follows from the sources and project files, whose own changes are seen.
 */
export const buildOutput = (path: string) => /(?:^|[\\/])(?:bin|obj)[\\/]/i.test(path);

/** Project files: a change can add or remove any type's usage (references, items, packages). */
const PROJECT_FILE = /\.(?:csproj|props|targets|slnx?)$/i;
/** Source files whose change can add or remove a C# type's usage of any name. */
const SOURCE_FILE = /\.(?:cs|cshtml|razor|xaml|axaml)$/i;
/**
 * What on a changed line can reveal or hide usages on other lines: a block comment, a verbatim or
 * raw string, a preprocessor directive other than a region, a `using` directive (it resolves the
 * names of the whole file; a `using` statement does not), an `extern alias` or a namespace.
 */
const FAR_REACHING = new RegExp(
  [
    String.raw`\/\*|\*\/|@\$?"|"""`,
    String.raw`^\s*#(?!\s*(?:end)?region\b)`,
    String.raw`^\s*(?:global\s+)?using\s+(?:static\s+)?(?:\w+\s*=\s*)?[\w.:]+(?:<[^;]*>)?\s*;`,
    String.raw`^\s*extern\s+alias\b|\bnamespace\b`,
    // Assembly scanning finds types other lines declare.
    `\\b(?:${SCAN_FILTERS}|AddClasses|RegisterAssemblyTypes)\\b`,
  ].join("|"),
  "m",
);
const IDENTIFIER = /[\p{L}_][\p{L}\p{N}_]*/gu;

const identifiers = (s: string) => new Set(s.match(IDENTIFIER));

/** The whole lines of `text` between two offsets. */
function lines(text: Text, from: number, to: number): string {
  return text.sliceString(text.lineAt(from).from, text.lineAt(to).to);
}

export interface Touched {
  /** Identifiers on the changed lines, before and after: a usage of one of them may have come or gone. */
  names: Set<string>;
  /** The change may reveal usages elsewhere in the file, of any name. */
  farReaching: boolean;
}

/** What a change of a C# document touches: the lines it replaced and the lines it wrote. */
export function touched(before: Text, after: Text, changes: ChangeSet): Touched {
  const names = new Set<string>();
  let farReaching = false;
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    for (const s of [lines(before, fromA, toA), lines(after, fromB, toB)]) {
      for (const m of s.matchAll(IDENTIFIER)) names.add(m[0]);
      farReaching ||= FAR_REACHING.test(s);
    }
  });
  return { names, farReaching };
}

// One coordinator for every C# editor: a single queue, a single request in flight, shared verdicts.

/** At most this many searches per {@link PAUSE}; the rest wait. */
const MAX_SEARCHES = 16;
const PAUSE = 10_000;
/** A "used" verdict is asked again after this long: a usage may have gone in a file no editor shows. */
const USED_TTL = 15 * 60_000;
const MAX_CACHED_FILES = 1000;

interface Cached {
  name: string;
  verdict: Verdict;
  /** When it was found (`Date.now()`). */
  at: number;
}

const editors = new Set<UnusedTypesPlugin>();
const views = new PathViews<UnusedTypesPlugin>();
/** Editors waiting for a pass, in the order asked. */
const queue = new Set<UnusedTypesPlugin>();
/**
 * Verdicts per path and type, kept until a change could alter them; an "unknown" one too, so that
 * a name too common to search is not searched again on every edit. In the order the files were
 * last checked, the oldest first.
 */
const verdicts = new Map<string, Map<string, Cached>>();
/** Whether the solution registers every class of an assembly (see {@link scanAll}); asked once until a change. */
let scansAll: Promise<boolean | null> | null = null;
/** Bumped when verdicts other than "used" are dropped: one found meanwhile may rest on the old text. */
let forgotten = 0;
/** Whether a directory's C# files belong to a class library (see {@link isApplicationProject}). */
const libraries = new Map<string, Promise<boolean>>();
/** The paths of open documents, for the backend's patches that name only the document. */
const docPaths = new Map<DocId, string>();
/** Documents with unsaved edits: closing one discards them. */
const unsaved = new Set<string>();
/** Bumped when passes in flight must stop: the project changed or the user's request goes first. */
let generation = 0;
let draining = false;
let inflight: RequestId | null = null;
/** The editor whose pass is running. */
let running: UnusedTypesPlugin | null = null;
/** Searches left until {@link refillAt}. */
let budget = MAX_SEARCHES;
let refillAt = 0;
let refillTimer: ReturnType<typeof setTimeout> | undefined;
/** A pass was cut short or held back (a foreground request, a busy server), and runs again later. */
let yielded = false;
let wasEnabled = true;
const scheduleDrain = debounce(() => void drain(), DELAY);
let offGlobal: Array<() => void> = [];

function enqueue(p: UnusedTypesPlugin) {
  queue.add(p);
  scheduleDrain();
}

function stopInflight() {
  generation++;
  if (inflight !== null) void commands.cancelRequest(inflight).catch(() => {});
  inflight = null;
}

/** The budget is spent: searches wait until {@link PAUSE} after it was last refilled. */
function pauseSearches() {
  if (refillAt > Date.now()) return;
  refillAt = Date.now() + PAUSE;
  clearTimeout(refillTimer);
  refillTimer = setTimeout(() => void drain(), PAUSE);
}

/** Checks the editors again, those on screen first; off-screen ones lose their stale diagnostics. */
function recheck() {
  for (const path of views.paths()) {
    if (![...views.of(path)].some((p) => p.onScreen())) setFileDiagnostics(path, SOURCE, []);
  }
  for (const p of editors) queue.add(p);
  scheduleDrain();
}

/** The verdicts of `path`, which becomes the file checked last; the oldest closed files' go. */
function fileVerdicts(path: string): Map<string, Cached> {
  const cached = verdicts.get(path) ?? new Map<string, Cached>();
  verdicts.delete(path);
  verdicts.set(path, cached);
  for (const old of verdicts.keys()) {
    if (verdicts.size <= MAX_CACHED_FILES) break;
    if (!tracked(old)) verdicts.delete(old);
  }
  return cached;
}

/** A verdict still to be trusted: a "used" one only for {@link USED_TTL}. */
const fresh = (c: Cached | undefined): Verdict | undefined =>
  c && (c.verdict !== "used" || Date.now() - c.at < USED_TTL) ? c.verdict : undefined;

/**
 * Drops the verdicts of `names`, and every one but "used" when `unused`: only a change that touches
 * a name can add or remove its usages.
 */
function forget(names: ReadonlySet<string>, unused: boolean) {
  if (unused || names.size) forgotten++;
  if (unused) scansAll = null;
  let dropped = false;
  for (const cached of verdicts.values()) {
    for (const [key, c] of cached) {
      if (names.has(c.name) || (unused && c.verdict !== "used")) {
        cached.delete(key);
        dropped = true;
      }
    }
  }
  if (dropped) recheck();
}

/** A change anywhere in the project may add a type's first usage: the "unused" verdicts are asked again. */
const usagesMayHaveCome = () => forget(new Set(), true);

/** A project file changed: which projects are libraries, and any usage, may have changed with it. */
function projectChanged() {
  libraries.clear();
  usagesMayHaveCome();
  recheck();
}

/**
 * A change of a file no C# editor shows, seen without its old text: it may add a usage of any name
 * (removed ones stay "used"); `discarded` when the change brings back text that is gone.
 */
function changedElsewhere(path: string, inserted: string, discarded: boolean) {
  if (PROJECT_FILE.test(path)) projectChanged();
  else if (SOURCE_FILE.test(path)) forget(identifiers(inserted), true);
  else if (MENTION_FILE.test(path)) forget(identifiers(inserted), discarded);
}

/** Whether a document is shown by one of these editors, which then see its changes themselves. */
const tracked = (path: string) => views.of(path).size > 0;

const pathOfDoc = (doc: DocId) =>
  docPaths.get(doc) ?? [...useEditorRegistry.getState().editors].find((h) => h.ctx.doc === doc)?.ctx.path;

function install() {
  wasEnabled = enabled();
  offGlobal = [
    // Answers given while the server loaded may have missed usages, never invented them; and a pass
    // that failed with no server ready left no verdict to drop, so every editor is checked again.
    onServerSettled(() => {
      usagesMayHaveCome();
      recheck();
    }),
    onEditorEvent((e) => {
      switch (e.type) {
        case "docOpened":
          docPaths.set(e.doc, e.path);
          break;
        case "docChanged":
          unsaved.add(e.path);
          // The changes of C# editors arrive through their own updates, with the text they replaced.
          if (!tracked(e.path)) changedElsewhere(e.path, e.changes.map((c) => c.insert).join("\n"), false);
          break;
        case "docSaved":
          unsaved.delete(e.path);
          break;
        case "docClosed":
          docPaths.delete(e.doc);
          // Closing discards unsaved edits: what they added goes, what they removed comes back.
          if (unsaved.delete(e.path)) changedElsewhere(e.path, "", true);
          break;
      }
    }),
    // The backend's edits of a document without a C# editor (an agent, a refactoring).
    onIdeEvent("docPatched", (e) => {
      const path = pathOfDoc(e.doc);
      const inserted = e.changes.map((c) => c.insert).join("\n");
      if (!path) forget(identifiers(inserted), true);
      else if (!tracked(path)) changedElsewhere(path, inserted, false);
    }),
    // Turned on again, the editors are checked anew; turned off, each pass clears its editor.
    subscribeInspectionProfile(() => {
      if (enabled() === wasEnabled) return;
      wasEnabled = enabled();
      recheck();
    }),
    onIdeEvent("workspaceEditApplied", usagesMayHaveCome),
    // Files changed on disk (a checkout, another tool); open documents report their own changes.
    onIdeEvent("fsChanged", (e) => {
      const paths = [...e.created, ...e.modified, ...e.removed].filter((path) => !buildOutput(path));
      const unopened = paths.filter((path) => !editorsFor(path).length);
      for (const path of e.removed) if (!tracked(path) && !buildOutput(path)) verdicts.delete(path);
      if (paths.some((path) => PROJECT_FILE.test(path))) projectChanged();
      else if (unopened.some((path) => SOURCE_FILE.test(path) || MENTION_FILE.test(path))) usagesMayHaveCome();
    }),
    // Requests the user waits for (Go to Declaration, a refactoring) go first.
    onForeground((foreground) => {
      if (foreground && inflight !== null) {
        stopInflight();
        yielded = true;
      } else if (!foreground && yielded) {
        yielded = false;
        scheduleDrain();
      }
    }),
  ];
}

function uninstall() {
  offGlobal.forEach((off) => off());
  offGlobal = [];
  scheduleDrain.cancel();
  clearTimeout(refillTimer);
  refillAt = 0;
  stopInflight();
  queue.clear();
  // Nothing is watched until the next C# editor opens: only "used" verdicts stay true meanwhile.
  for (const cached of verdicts.values()) for (const [key, c] of cached) if (c.verdict !== "used") cached.delete(key);
  libraries.clear();
  scansAll = null;
  docPaths.clear();
  unsaved.clear();
}

/** Runs the queued passes one after another, until the queue is empty or the project changes. */
async function drain() {
  if (draining) return;
  draining = true;
  const started = generation;
  if (Date.now() >= refillAt) budget = MAX_SEARCHES;
  try {
    for (const p of queue) {
      if (generation !== started) return;
      if (inForeground() || serverBusy(SERVERS)) {
        // The server's answers may be partial while it loads; a settled server drops the "unused" verdicts anyway.
        yielded = true;
        if (!inForeground()) scheduleDrain();
        return;
      }
      queue.delete(p);
      running = p;
      // oxlint-disable-next-line no-await-in-loop -- one editor at a time: Find Usages and counts share the server
      const done = await p.run(() => generation === started);
      running = null;
      if (!done) {
        queue.add(p);
        // Out of budget: the rest waits for the pause to end.
        if (budget <= 0) {
          pauseSearches();
          return;
        }
      }
    }
  } finally {
    running = null;
    draining = false;
    if (generation !== started && queue.size) scheduleDrain();
  }
}

/** Whether the C# file at `path` belongs to a class library: its nearest project file says so. */
const inLibrary = (path: string) => libraryDirectory(dirname(path));

function libraryDirectory(dir: string): Promise<boolean> {
  let known = libraries.get(dir);
  if (!known) {
    known = (async () => {
      const entries = await call(commands.fsReadDir(dir)).catch(() => null);
      // Unreadable: its project is unknown, so its types may be used from outside.
      if (!entries) return true;
      const project = entries.find((e) => e.kind !== "dir" && /\.csproj$/i.test(e.name));
      if (project) return !isApplicationProject(await call(commands.fsReadText(project.path)).catch(() => ""));
      const parent = dirname(dir);
      // No project file up to the root: unknown too.
      return parent === dir ? true : libraryDirectory(parent);
    })();
    libraries.set(dir, known);
  }
  return known;
}

/** Whether files the C# references don't see mention `name`: `null` when a search did not finish. */
async function mentioned(t: TypeDeclaration, wanted: () => boolean): Promise<boolean | null> {
  const inMarkup = await search({ pattern: t.name, isRegex: false, include: MENTION_MASK });
  if (inMarkup !== false || !wanted()) return inMarkup;
  const inCode = await search({ pattern: codeMention(t.name, baseTypes(t.tail)), isRegex: true, include: "*.cs" });
  if (inCode !== false || !wanted() || !instantiable(t)) return inCode;
  scansAll ??= search({ pattern: scanAll.source, isRegex: true, include: "*.cs" });
  const all = scansAll;
  const result = await all;
  // Not finished: asked again next time.
  if (result === null && scansAll === all) scansAll = null;
  return result;
}

async function search(query: { pattern: string; isRegex: boolean; include: string }): Promise<boolean | null> {
  const request = nextRequestId();
  inflight = request;
  budget--;
  let found = false;
  try {
    const summary = await streamSearch(
      request,
      {
        pattern: query.pattern,
        isRegex: query.isRegex,
        caseSensitive: true,
        wholeWord: !query.isRegex,
        include: [query.include],
        exclude: [],
        scope: { kind: "project" },
        maxMatches: 1,
        // A large file skipped could hold the only mention, and the summary would not say so.
        skipLargeFiles: false,
      },
      () => (found = true),
    );
    if (found) return true;
    return summary && !summary.cancelled && !summary.limitHit ? false : null;
  } catch {
    return found || null;
  } finally {
    if (inflight === request) inflight = null;
  }
}

/** The types with their keys among the file's verdicts: kind, name and place among the same-named ones. */
function keyed(types: readonly TypeDeclaration[]): Array<[string, TypeDeclaration]> {
  const seen = new Map<string, number>();
  return types.map((t) => {
    const k = `${t.kind} ${t.name}`;
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return [`${k} ${n}`, t];
  });
}

class UnusedTypesPlugin {
  private closed = false;
  private path: string | null = null;
  /**
   * What the text declares, worked out once per text: the types only references can show used (the
   * rest are used whatever the project), keyed among the file's verdicts.
   */
  private outline: { text: Text; candidates: Array<[string, TypeDeclaration]>; keys: Set<string> } | null = null;

  constructor(private view: EditorView) {
    if (!editors.size) install();
    editors.add(this);
    this.track();
    enqueue(this);
  }

  onScreen(): boolean {
    return !this.closed && this.view.dom.isConnected;
  }

  update(u: ViewUpdate) {
    this.track();
    if (u.docChanged) {
      // The search in flight asks about a text that is gone.
      if (running === this) stopInflight();
      const { names, farReaching } = touched(u.startState.doc, u.state.doc, u.changes);
      forget(names, farReaching);
    }
    if (u.docChanged || shownAgain(u)) enqueue(this);
  }

  destroy() {
    this.closed = true;
    queue.delete(this);
    editors.delete(this);
    this.release();
    if (!editors.size) uninstall();
  }

  /** Follows the document's path: a renamed file's old path loses its diagnostics. */
  private track() {
    const doc = docOf(this.view);
    const path = doc && !doc.virtual ? doc.path : null;
    if (path === this.path) return;
    this.release();
    this.path = path;
    if (path) views.add(path, this);
  }

  private release() {
    // Its verdicts stay: changes of the closed file still arrive (on disk, from the backend, other editors).
    if (this.path && views.remove(this.path, this)) setFileDiagnostics(this.path, SOURCE, []);
    this.path = null;
  }

  /**
   * One pass over this editor's types; `false` when the coordinator cut it short and it runs again
   * (a change of this editor's own text queues it anyway).
   */
  async run(current: () => boolean): Promise<boolean> {
    // Off screen: checked once shown again.
    if (!this.onScreen()) return true;
    this.track();
    const doc = docOf(this.view);
    if (!doc || doc.virtual) return true;
    const path = doc.path;
    if (!enabled()) {
      setFileDiagnostics(path, SOURCE, []);
      return true;
    }
    const text = this.view.state.doc;
    const wanted = () => current() && !this.closed && this.view.state.doc === text && this.path === path;
    try {
      if (this.outline?.text !== text) {
        const items = await lspRequest(() => commands.docOutline(doc.doc), wanted);
        if (!wanted()) return current();
        const candidates = keyed(typeDeclarations(items, text)).filter(([, t]) => !usedImplicitly(t, text, false));
        this.outline = { text, candidates, keys: new Set(candidates.map(([key]) => key)) };
      }
      const outline = this.outline;
      const library = await inLibrary(path);
      if (!wanted()) return current();
      const cached = fileVerdicts(path);
      const found: Diagnostic[] = [];
      let complete = true;
      for (const [key, t] of outline.candidates) {
        // Only this depends on the project, which a project file's change may turn into a library.
        if (library && t.exported) continue;
        let verdict = fresh(cached.get(key));
        if (verdict === undefined) {
          if (inForeground()) {
            yielded = true;
            return false;
          }
          if (budget <= 0) {
            complete = false;
            continue;
          }
          const epoch = forgotten;
          // oxlint-disable-next-line no-await-in-loop -- one request at a time: Find Usages and counts share the server
          verdict = await this.verdict(doc.doc, path, t, wanted);
          if (!wanted()) return current();
          // Usages may have come while it was searched: asked again, not reported meanwhile.
          if (verdict !== "used" && forgotten !== epoch) {
            complete = false;
            continue;
          }
          cached.set(key, { name: t.name, verdict, at: Date.now() });
        }
        if (verdict === "unused") found.push(unusedDiagnostic(t));
      }
      // Types no longer declared here, or used whatever the project: their verdicts would only take up room.
      for (const key of cached.keys()) if (!outline.keys.has(key)) cached.delete(key);
      setFileDiagnostics(path, SOURCE, found);
      return complete;
    } catch {
      // The server is not ready, the text changed or the pass was cancelled: a later pass checks again.
      return current();
    }
  }

  private async verdict(doc: DocId, path: string, t: TypeDeclaration, wanted: () => boolean): Promise<Verdict> {
    const request = nextRequestId();
    inflight = request;
    budget--;
    let refs: References;
    try {
      refs = await lspRequest(
        () =>
          commands.lspReferences(request, doc, { line: t.line, col: t.col }, false, true, false, false, new Channel()),
        wanted,
      );
    } finally {
      if (inflight === request) inflight = null;
    }
    const verdict = referencesVerdict(refs, path, t);
    if (verdict !== "unused" || !wanted()) return verdict;
    const named = await mentioned(t, wanted);
    return named === null ? "unknown" : named ? "used" : "unused";
  }
}

const plugin = ViewPlugin.fromClass(UnusedTypesPlugin);

export const unusedTypesExtension = (): Extension => plugin;
