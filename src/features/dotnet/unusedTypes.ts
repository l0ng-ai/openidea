/**
 * Rider's "Class is never used" for C#: a class, struct, interface or enum no code outside itself
 * refers to is shown as unused (the scheme's Unused symbol colour, with a warning). Roslyn reports
 * unused private members only; types are checked here with the project-wide references query of
 * Find Usages: the narrower query of the usages count can miss references, and a "never used"
 * warning must not rest on it.
 *
 * The rules are conservative, as a warning must not be wrong: a type counts as used unless nothing
 * could use it without a reference the search sees. So are left alone:
 * - public and protected types of a class library (code outside the solution may use them); only
 *   applications and test projects have theirs checked;
 * - types carrying an attribute other than a few descriptive ones (`[Obsolete]`, `[Flags]`,
 *   `[DebuggerDisplay]` …): attributes are read through reflection, and serialization, DI scanning,
 *   `[UsedImplicitly]`, `[PublicAPI]` and attributes marked `[MeansImplicitUse]` all mark types so;
 * - types with members a framework calls (test methods, benchmarks, serialized members, Unity's
 *   `[SerializeField]` and `[RuntimeInitializeOnLoadMethod]`, an entry point, conventional
 *   middleware's `Invoke(HttpContext)`);
 * - subtypes of the bases a framework instantiates (ASP.NET Core, SignalR, hosted services,
 *   MediatR, EF Core, Unity's `MonoBehaviour` and `ScriptableObject` …);
 * - partial types (used through their other parts) and static ones (through extension methods);
 * - types whose name a string literal of the C# code mentions (`Type.GetType("App.Plugin")`), or
 *   a Razor, XAML, JSON, XML or config file: those compile into the assembly or name types loaded
 *   through reflection, and the C# references don't see them.
 *
 * Cost: only editors on screen are checked, one at a time across all editors and one request at a
 * time, after a quiet spell, at most {@link MAX_SEARCHES} searches in a row before the next spell;
 * requests the user waits for go first and cancel the search in flight. Verdicts are kept per type
 * and dropped only when a change could alter them: an edit drops the verdicts of the names on the
 * lines it touches (a usage is added or removed only there), and the "unused" ones when it touches
 * a comment, a multi-line string, a preprocessor directive or a `using`, which can reveal a usage
 * elsewhere; a project file, a rename across files, a change on disk or the server's reload drop
 * them all.
 */
import { Channel } from "@tauri-apps/api/core";
import type { ChangeSet, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { Diagnostic, DocId, Location, References } from "@/bindings";
import { editorsFor, onEditorEvent, shownAgain } from "@/editor/api";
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
import { dirname } from "@/platform/project";
import { streamSearch } from "@/platform/textSearch";

const SOURCE = CSHARP_UNUSED_TYPES_PRODUCER;
const DELAY = 1500;
/** The C# servers (`languages/csharp.toml`): no pass starts while one is starting or busy. */
const SERVERS = ["roslyn-language-server", "csharp-ls"];

/** Turned off in the inspection profile: no Find Usages is run, and nothing is reported. */
const enabled = () => inspectionProfile()[CSHARP_UNUSED_TYPES_INSPECTION]?.enabled !== false;

const MESSAGES = new Map<SymbolKind, (name: string) => string>([
  ["class", (name) => tx`Class '${name}' is never used`],
  ["struct", (name) => tx`Struct '${name}' is never used`],
  ["interface", (name) => tx`Interface '${name}' is never used`],
  ["enum", (name) => tx`Enum '${name}' is never used`],
]);

export interface TypeDeclaration {
  name: string;
  kind: SymbolKind;
  /** Where the name is (0-based line, UTF-16 column). */
  line: number;
  col: number;
  endCol: number;
  /** The declaration's attributes and header, up to its body. */
  header: string;
  /** Offsets of the body (`{ … }`, or `;` of a record without one). */
  bodyFrom: number;
  to: number;
  /** 0-based lines of the whole declaration. */
  startLine: number;
  endLine: number;
  /** Visible outside its assembly: public or protected, and so is every type it is nested in. */
  exported: boolean;
}

/** The type declarations of an outline, nested ones included. */
export function typeDeclarations(items: readonly OutlineItem[], text: Text): TypeDeclaration[] {
  const out: TypeDeclaration[] = [];
  const walk = (list: readonly OutlineItem[], outerExported: boolean) => {
    for (const it of list) {
      let exported = outerExported;
      if (MESSAGES.has(it.kind)) {
        const from = posToOffset(text, it.range.start);
        const to = posToOffset(text, it.range.end);
        const name = posToOffset(text, it.selection_range.start);
        const open = text.sliceString(name, to).search(/[{;]/);
        const bodyFrom = open < 0 ? to : name + open;
        const header = text.sliceString(from, bodyFrom);
        const modifiers = header.replace(/\[[^\]]*\]/g, " ");
        exported &&= /\b(?:public|protected)\b/.test(modifiers) && !/\bprivate\s+protected\b/.test(modifiers);
        out.push({
          name: it.name,
          kind: it.kind,
          line: it.selection_range.start.line,
          col: it.selection_range.start.col,
          endCol: it.selection_range.end.col,
          header,
          bodyFrom,
          to,
          startLine: it.range.start.line,
          endLine: it.range.end.line,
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
  "Fact",
  "Theory",
  "SkippableFact",
  "SkippableTheory",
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
/**
 * Base types whose subtypes a framework instantiates or finds by assembly scanning: ASP.NET Core,
 * SignalR, hosted services, AutoMapper, MediatR, FluentValidation, EF Core, Quartz, System.Text.Json
 * and Newtonsoft converters, Blazor, Razor Pages, tag helpers and view components, Unity; attribute
 * classes too.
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
    "\\w*DbContext",
    "Migration",
    "IJob",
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
 * Where the attribute section that opens at `from` (`[`) ends (after its `]`), strings and nested
 * brackets (`new[] { … }`) skipped; `-1` when it does not end.
 */
function sectionEnd(s: string, from: number): number {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'") {
      for (i++; i < s.length && s[i] !== c; i++) if (s[i] === "\\") i++;
    } else if (c === "[") depth++;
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
    if (c === '"' || c === "'") {
      for (i++; i < inner.length && inner[i] !== c; i++) if (inner[i] === "\\") i++;
    } else if ("([{<".includes(c)) depth++;
    else if (")]}>".includes(c)) depth--;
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

/** The attribute sections that open the declaration header, in order. */
function leadingSections(header: string): string[] {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    while (i < header.length && /\s/.test(header[i]!)) i++;
    // Doc comments and comments between the attributes.
    if (header.startsWith("//", i)) {
      const eol = header.indexOf("\n", i);
      i = eol < 0 ? header.length : eol;
      continue;
    }
    if (header.startsWith("/*", i)) {
      const close = header.indexOf("*/", i + 2);
      i = close < 0 ? header.length : close + 2;
      continue;
    }
    if (header[i] !== "[") return out;
    const end = sectionEnd(header, i);
    if (end < 0) return out;
    out.push(header.slice(i, end));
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

/** Whether the type is used without a reference in code, so it is never reported. */
export function usedImplicitly(t: TypeDeclaration, text: Text, library: boolean): boolean {
  if (library && t.exported) return true;
  const modifiers = t.header.replace(/\[[^\]]*\]/g, " ");
  if (/\b(?:partial|static)\b/.test(modifiers)) return true;
  if (t.name === "Program" || t.name === "Startup" || (t.kind === "class" && t.name.endsWith("Controller")))
    return true;
  if (leadingSections(t.header).some((s) => attributeNames(s).some((a) => !DESCRIPTIVE_ATTRIBUTES.has(a)))) return true;
  const colon = modifiers.indexOf(":");
  if (colon >= 0 && IMPLICIT_BASE.test(modifiers.slice(colon))) return true;
  const body = text.sliceString(t.bodyFrom, t.to);
  return IMPLICIT_MEMBER.test(body) || memberAttributeNames(body).some((a) => IMPLICIT_MEMBER_ATTRIBUTES.has(a));
}

/**
 * Whether a project file builds an application or a test project, whose public types no code
 * outside the solution uses; anything else (a library, a Unity assembly, an unknown project) may be
 * used from outside.
 */
export function isApplicationProject(project: string): boolean {
  return (
    /<OutputType>\s*(?:Win)?Exe\s*<\/OutputType>/i.test(project) ||
    /<Project\b[^>]*\bSdk\s*=\s*"Microsoft\.NET\.Sdk\.(?:Web|Worker|BlazorWebAssembly)"/i.test(project) ||
    /<IsTestProject>\s*true\s*<\/IsTestProject>/i.test(project) ||
    /<PackageReference\b[^>]*\bInclude\s*=\s*"(?:Microsoft\.NET\.Test\.Sdk|xunit(?:\.v3)?|NUnit|MSTest(?:\.TestFramework)?)"/i.test(
      project,
    )
  );
}

/** Whether a reference is outside the type's own declaration (its own members don't use it). */
export const outside = (path: string, t: TypeDeclaration) => (l: Location) =>
  l.path !== path || l.range.start.line < t.startLine || l.range.start.line > t.endLine;

/** `unknown`: the search may have missed usages (still indexing, too many files), so nothing is said. */
export type Verdict = "used" | "unused" | "unknown";

export function referencesVerdict(refs: References, path: string, t: TypeDeclaration): Verdict {
  if (refs.incomplete) return "unknown";
  return refs.locations.some(outside(path, t)) ? "used" : "unused";
}

export function unusedDiagnostic(t: TypeDeclaration): Diagnostic {
  return {
    range: { start: { line: t.line, col: t.col }, end: { line: t.line, col: t.endCol } },
    severity: "warning",
    message: MESSAGES.get(t.kind)!(t.name),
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
 * Files that name types the C# references don't see: markup compiled into the assembly, and
 * configuration naming types loaded through reflection.
 */
const MENTION_MASK = ["cshtml", "razor", "xaml", "axaml", "json", "xml", "config"].map((e) => `*.${e}`).join(",");

/** A C# string literal on one line that holds `name` as a word: `Type.GetType("App.Plugin")`. */
export const stringMention = (name: string) => `"[^"\\r\\n]*\\b${name}\\b[^"\\r\\n]*"`;

/** Project files: a change can add or remove any type's usage (references, items, packages). */
const PROJECT_FILE = /\.(?:csproj|props|targets|slnx?)$/i;
/** Files whose change can add or remove a C# type's usage. */
const CSHARP_PROJECT_FILE = /\.(?:cs|csproj|props|targets|slnx?|cshtml|razor|xaml|axaml)$/i;
/**
 * What on a changed line can reveal or hide usages on other lines: a block comment, a verbatim or
 * raw string, a preprocessor directive, a `using` (it resolves the names of the whole file) or a
 * namespace.
 */
const FAR_REACHING = /\/\*|\*\/|@"|"""|^\s*#|\b(?:using|namespace)\b/m;
const IDENTIFIER = /[\p{L}_][\p{L}\p{N}_]*/gu;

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

/** At most this many searches in a row; the rest wait for the next quiet spell. */
const MAX_SEARCHES = 16;

interface Cached {
  name: string;
  verdict: Exclude<Verdict, "unknown">;
}

const editors = new Set<UnusedTypesPlugin>();
const views = new PathViews<UnusedTypesPlugin>();
/** Editors waiting for a pass, in the order asked. */
const queue = new Set<UnusedTypesPlugin>();
/** Verdicts per path and type, kept until a change could alter them. */
const verdicts = new Map<string, Map<string, Cached>>();
/** Whether a directory's C# files belong to a class library (see {@link isApplicationProject}). */
const libraries = new Map<string, Promise<boolean>>();
/** Bumped when passes in flight must stop: the project changed or the user's request goes first. */
let generation = 0;
let draining = false;
let inflight: RequestId | null = null;
/** The editor whose pass is running. */
let running: UnusedTypesPlugin | null = null;
/** Searches left in this run of the queue. */
let budget = MAX_SEARCHES;
/** A pass was cut short or held back (a foreground request, a busy server, the budget), and runs again later. */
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

/** Checks the editors again, those on screen first; off-screen ones lose their stale diagnostics. */
function recheck() {
  for (const path of views.paths()) {
    if (![...views.of(path)].some((p) => p.onScreen())) setFileDiagnostics(path, SOURCE, []);
  }
  for (const p of editors) queue.add(p);
  scheduleDrain();
}

/** A change in the project may add or remove any type's last usage: every verdict is asked again. */
function invalidate() {
  verdicts.clear();
  libraries.clear();
  stopInflight();
  recheck();
}

/**
 * Drops the verdicts of `names`, and every "unused" one when `unused`: only a change that touches a
 * name can add or remove its usages.
 */
function forget(names: ReadonlySet<string>, unused: boolean) {
  let dropped = false;
  for (const cached of verdicts.values()) {
    for (const [key, c] of cached) {
      if (names.has(c.name) || (unused && c.verdict === "unused")) {
        cached.delete(key);
        dropped = true;
      }
    }
  }
  if (dropped) recheck();
}

/** A change seen without its old text: it may add a usage of any name (removed ones stay "used"). */
function changedElsewhere(path: string, inserted: string) {
  if (PROJECT_FILE.test(path)) invalidate();
  else if (CSHARP_PROJECT_FILE.test(path)) forget(new Set(inserted.match(IDENTIFIER)), true);
}

/** Whether a document is shown by one of these editors, which then see its changes themselves. */
const tracked = (path: string) => views.of(path).size > 0;

function install() {
  wasEnabled = enabled();
  offGlobal = [
    onServerSettled(invalidate),
    onEditorEvent((e) => {
      // The changes of C# editors arrive through their own updates, with the text they replaced.
      if (e.type === "docChanged" && !tracked(e.path))
        changedElsewhere(e.path, e.changes.map((c) => c.insert).join("\n"));
      // Closing discards unsaved edits: what they added goes, what they removed comes back.
      else if (e.type === "docClosed") changedElsewhere(e.path, "");
    }),
    onIdeEvent("docPatched", (e) => {
      if ([...editors].some((p) => p.shows(e.doc))) return;
      forget(new Set(e.changes.flatMap((c) => c.insert.match(IDENTIFIER) ?? [])), true);
    }),
    // Turned on again, the editors are checked anew; turned off, each pass clears its editor.
    subscribeInspectionProfile(() => {
      if (enabled() === wasEnabled) return;
      wasEnabled = enabled();
      invalidate();
    }),
    onIdeEvent("workspaceEditApplied", invalidate),
    // Files changed on disk (a checkout, another tool); open documents report their own changes.
    onIdeEvent("fsChanged", (e) => {
      const paths = [...e.created, ...e.modified, ...e.removed];
      if (paths.some((path) => CSHARP_PROJECT_FILE.test(path) && (PROJECT_FILE.test(path) || !editorsFor(path).length)))
        invalidate();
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
  stopInflight();
  queue.clear();
  verdicts.clear();
  libraries.clear();
}

/** Runs the queued passes one after another, until the queue is empty or the project changes. */
async function drain() {
  if (draining) return;
  draining = true;
  const started = generation;
  budget = MAX_SEARCHES;
  try {
    for (const p of queue) {
      if (generation !== started) return;
      if (inForeground() || serverBusy(SERVERS)) {
        // The server's answers may be partial while it loads; a settled server invalidates anyway.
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
        // Out of budget: the rest waits for the next quiet spell.
        if (budget <= 0) {
          scheduleDrain();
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
function inLibrary(path: string): Promise<boolean> {
  const dir = dirname(path);
  let known = libraries.get(dir);
  if (!known) {
    known = (async () => {
      const entries = await call(commands.fsReadDir(dir)).catch(() => []);
      const project = entries.find((e) => e.kind !== "dir" && /\.csproj$/i.test(e.name));
      if (project) return !isApplicationProject(await call(commands.fsReadText(project.path)).catch(() => ""));
      const parent = dirname(dir);
      // No project file up to the root: unknown, so used from outside as far as anyone knows.
      return parent === dir ? true : inLibrary(dir);
    })();
    libraries.set(dir, known);
  }
  return known;
}

/** Whether files the C# references don't see mention `name`: `null` when a search did not finish. */
async function mentioned(name: string, wanted: () => boolean): Promise<boolean | null> {
  const inMarkup = await search({ pattern: name, isRegex: false, include: MENTION_MASK });
  if (inMarkup !== false || !wanted()) return inMarkup;
  return search({ pattern: stringMention(name), isRegex: true, include: "*.cs" });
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
        skipLargeFiles: true,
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
  private outline: { text: Text; types: TypeDeclaration[] } | null = null;

  constructor(private view: EditorView) {
    if (!editors.size) install();
    editors.add(this);
    this.track();
    enqueue(this);
  }

  onScreen(): boolean {
    return !this.closed && this.view.dom.isConnected;
  }

  shows(doc: DocId): boolean {
    return docOf(this.view)?.doc === doc;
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
    if (this.path && views.remove(this.path, this)) {
      setFileDiagnostics(this.path, SOURCE, []);
      // Closed, its file's changes are no longer seen.
      verdicts.delete(this.path);
    }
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
        this.outline = { text, types: typeDeclarations(items, text) };
      }
      const library = await inLibrary(path);
      if (!wanted()) return current();
      let cached = verdicts.get(path);
      if (!cached) verdicts.set(path, (cached = new Map()));
      const found: Diagnostic[] = [];
      let complete = true;
      for (const [key, t] of keyed(this.outline.types)) {
        if (usedImplicitly(t, text, library)) continue;
        let verdict: Verdict | undefined = cached.get(key)?.verdict;
        if (verdict === undefined) {
          if (inForeground()) {
            yielded = true;
            return false;
          }
          if (budget <= 0) {
            complete = false;
            continue;
          }
          // oxlint-disable-next-line no-await-in-loop -- one request at a time: Find Usages and counts share the server
          verdict = await this.verdict(doc.doc, path, t, wanted);
          if (!wanted()) return current();
          if (verdict !== "unknown") cached.set(key, { name: t.name, verdict });
        }
        if (verdict === "unused") found.push(unusedDiagnostic(t));
      }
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
        () => commands.lspReferences(request, doc, { line: t.line, col: t.col }, false, true, false, new Channel()),
        wanted,
      );
    } finally {
      if (inflight === request) inflight = null;
    }
    const verdict = referencesVerdict(refs, path, t);
    if (verdict !== "unused" || !wanted()) return verdict;
    const named = await mentioned(t.name, wanted);
    return named === null ? "unknown" : named ? "used" : "unused";
  }
}

const plugin = ViewPlugin.fromClass(UnusedTypesPlugin);

export const unusedTypesExtension = (): Extension => plugin;
