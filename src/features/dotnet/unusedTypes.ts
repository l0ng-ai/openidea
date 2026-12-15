/**
 * Rider's "Class is never used" for C#: a class, struct, interface or enum no code outside itself
 * refers to is shown as unused (the scheme's Unused symbol colour, with a warning). Roslyn reports
 * unused private members only; types are checked here with the project-wide references query of
 * Find Usages: the narrower query of the usages count can miss references, and a "never used"
 * warning must not rest on it. Rider tells UnusedType.Local (types other assemblies cannot see:
 * private, internal, nested in one) from UnusedType.Global (public and protected ones), and reports
 * both after a solution-wide analysis, class libraries included. The search here is solution-wide
 * too, so a public type no code in the solution uses is unused as well; one meant for code outside
 * the solution is marked `[PublicAPI]`, as in Rider. Types a framework finds by itself are left
 * alone, as ReSharper leaves them: ASP.NET controllers and middleware, SignalR hubs, hosted
 * services, handlers and profiles found by assembly scanning, test classes, entry points and
 * `[UsedImplicitly]` ones; so are partial types (used through their other parts) and static ones
 * (through extension methods).
 *
 * Razor views and XAML compile into their project's assembly, so a type (internal there, or public
 * in a library it references) can be used from a `.cshtml`, `.razor` or `.xaml` file the C#
 * references don't see: when the workspace has such files, a type whose name appears in one of them
 * as a word counts as used.
 *
 * Cost: only editors on screen are checked, one at a time across all editors and one request at a
 * time, after a quiet spell; verdicts are cached per document text and type until anything in the
 * project changes, and requests the user waits for go first.
 */
import { Channel } from "@tauri-apps/api/core";
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { Diagnostic, DocId, Location, References } from "@/bindings";
import { onEditorEvent, shownAgain } from "@/editor/api";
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

/** Attributes that make a type used: by the framework that finds it, or by the author's say. */
const IMPLICIT_ATTRIBUTE =
  /\[\s*(?:[\w.]+\.)?(?:ApiController|Controller|UsedImplicitly|PublicAPI|MeansImplicitUse|TestFixture|TestClass|SetUpFixture)(?:Attribute)?\b/;
/**
 * Base types whose subtypes a framework instantiates or finds by assembly scanning: ASP.NET Core,
 * SignalR, hosted services, AutoMapper, MediatR, FluentValidation, EF Core, Quartz, System.Text.Json
 * and Newtonsoft converters, Blazor, Razor Pages, tag helpers and view components; attribute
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
    "\\w*Attribute",
  ].join("|")})\\b`,
);
/**
 * Test methods (NUnit, xUnit, MSTest), an entry point, and the `Invoke`/`InvokeAsync(HttpContext …)`
 * of conventional ASP.NET Core middleware: the type runs without a reference.
 */
const IMPLICIT_MEMBER =
  /\[\s*(?:Test|TestCase|TestCaseSource|Fact|Theory|TestMethod|DataTestMethod)\b|\bstatic\s+(?:async\s+)?[\w<>]+\s+Main\s*\(|\bpublic\s+(?:async\s+)?[\w.<>]+\s+Invoke(?:Async)?\s*\(\s*(?:[\w.]+\.)?HttpContext\b/;

/** Markup the C# references don't see, compiled into its project's assembly. */
const MARKUP_EXTENSIONS = new Set(["cshtml", "razor", "xaml", "axaml"]);
const MARKUP_MASK = [...MARKUP_EXTENSIONS].map((e) => `*.${e}`).join(",");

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
}

/** The type declarations of an outline, nested ones included. */
export function typeDeclarations(items: readonly OutlineItem[], text: Text): TypeDeclaration[] {
  const out: TypeDeclaration[] = [];
  const walk = (list: readonly OutlineItem[]) => {
    for (const it of list) {
      if (MESSAGES.has(it.kind)) {
        const from = posToOffset(text, it.range.start);
        const to = posToOffset(text, it.range.end);
        const name = posToOffset(text, it.selection_range.start);
        const open = text.sliceString(name, to).search(/[{;]/);
        const bodyFrom = open < 0 ? to : name + open;
        out.push({
          name: it.name,
          kind: it.kind,
          line: it.selection_range.start.line,
          col: it.selection_range.start.col,
          endCol: it.selection_range.end.col,
          header: text.sliceString(from, bodyFrom),
          bodyFrom,
          to,
          startLine: it.range.start.line,
          endLine: it.range.end.line,
        });
      }
      if (it.children.length) walk(it.children);
    }
  };
  walk(items);
  return out;
}

/** Whether the type is used without a reference in code, so it is never reported. */
export function usedImplicitly(t: TypeDeclaration, text: Text): boolean {
  const modifiers = t.header.replace(/\[[^\]]*\]/g, " ");
  if (/\b(?:partial|static)\b/.test(modifiers)) return true;
  if (t.name === "Program" || t.name === "Startup" || (t.kind === "class" && t.name.endsWith("Controller")))
    return true;
  const colon = modifiers.indexOf(":");
  return (
    IMPLICIT_ATTRIBUTE.test(t.header) ||
    (colon >= 0 && IMPLICIT_BASE.test(modifiers.slice(colon))) ||
    IMPLICIT_MEMBER.test(text.sliceString(t.bodyFrom, t.to))
  );
}

/** The types worth a references search: those not used implicitly. */
export function candidates(types: readonly TypeDeclaration[], text: Text): TypeDeclaration[] {
  return types.filter((t) => !usedImplicitly(t, text));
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

/** Files whose change can add or remove a C# type's usage. */
const CSHARP_PROJECT_FILE = /\.(?:cs|csproj|props|targets|slnx?|cshtml|razor|xaml|axaml)$/i;

// One coordinator for every C# editor: a single queue, a single request in flight, a shared cache.

const editors = new Set<UnusedTypesPlugin>();
const views = new PathViews<UnusedTypesPlugin>();
/** Editors waiting for a pass, in the order asked. */
const queue = new Set<UnusedTypesPlugin>();
/** Verdicts per path, valid for that document text, until anything in the project changes. */
const cache = new Map<string, { text: Text; verdicts: Map<string, Exclude<Verdict, "unknown">> }>();
/** Whether the workspace has markup that can use a C# type; `null` until asked. */
let markup: Promise<boolean> | null = null;
/** Bumped when passes in flight must stop: the project changed or the user's request goes first. */
let generation = 0;
let draining = false;
let inflight: RequestId | null = null;
/** A pass was cut short or held back (a foreground request, a busy server), and runs again later. */
let yielded = false;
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

/** A change in the project may add or remove a type's last usage: every verdict is asked again. */
function invalidate() {
  cache.clear();
  markup = null;
  stopInflight();
  // Editors off screen are checked again when shown; until then their verdicts may be stale.
  for (const path of views.paths()) {
    if (![...views.of(path)].some((p) => p.onScreen())) setFileDiagnostics(path, SOURCE, []);
  }
  for (const p of editors) queue.add(p);
  scheduleDrain();
}

function install() {
  offGlobal = [
    onServerSettled(invalidate),
    onEditorEvent((e) => {
      if ((e.type === "docChanged" || e.type === "docClosed") && CSHARP_PROJECT_FILE.test(e.path)) invalidate();
    }),
    onIdeEvent("docPatched", invalidate),
    // Turned on again, the editors are checked anew; turned off, each pass clears its editor.
    subscribeInspectionProfile(invalidate),
    onIdeEvent("workspaceEditApplied", invalidate),
    onIdeEvent("fsChanged", (e) => {
      if ([...e.created, ...e.modified, ...e.removed].some((path) => CSHARP_PROJECT_FILE.test(path))) invalidate();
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
  cache.clear();
  markup = null;
}

/** Runs the queued passes one after another, until the queue is empty or the project changes. */
async function drain() {
  if (draining) return;
  draining = true;
  const started = generation;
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
      // oxlint-disable-next-line no-await-in-loop -- one editor at a time: Find Usages and counts share the server
      if (!(await p.run(() => generation === started))) queue.add(p);
    }
  } finally {
    draining = false;
    if (generation !== started && queue.size) scheduleDrain();
  }
}

function hasMarkup(): Promise<boolean> {
  markup ??= call(commands.indexFileExtensions()).then(
    (counts) => counts.some((c) => c.files > 0 && MARKUP_EXTENSIONS.has(c.extension.replace(/^\./, "").toLowerCase())),
    // Unknown: searched as if there were markup, so a failed search says nothing.
    () => true,
  );
  return markup;
}

/** Whether a Razor or XAML file names the type: `null` when the search did not finish. */
async function inMarkup(name: string): Promise<boolean | null> {
  const request = nextRequestId();
  inflight = request;
  let found = false;
  try {
    const summary = await streamSearch(
      request,
      {
        pattern: name,
        isRegex: false,
        caseSensitive: true,
        wholeWord: true,
        include: [MARKUP_MASK],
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

  update(u: ViewUpdate) {
    this.track();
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
        this.outline = { text, types: typeDeclarations(items, text) };
      }
      let entry = cache.get(path);
      if (!entry || (entry.text !== text && !entry.text.eq(text))) {
        entry = { text, verdicts: new Map() };
        cache.set(path, entry);
      }
      const found: Diagnostic[] = [];
      for (const t of candidates(this.outline.types, text)) {
        if (inForeground()) {
          yielded = true;
          return false;
        }
        const key = `${t.line}:${t.col}:${t.name}`;
        let verdict: Verdict | undefined = entry.verdicts.get(key);
        if (verdict === undefined) {
          // oxlint-disable-next-line no-await-in-loop -- one request at a time: Find Usages and counts share the server
          verdict = await this.verdict(doc.doc, path, t, wanted);
          if (!wanted()) return current();
          if (verdict !== "unknown") entry.verdicts.set(key, verdict);
        }
        if (verdict === "unused") found.push(unusedDiagnostic(t));
      }
      setFileDiagnostics(path, SOURCE, found);
      return true;
    } catch {
      // The server is not ready, the text changed or the pass was cancelled: a later pass checks again.
      return current();
    }
  }

  private async verdict(doc: DocId, path: string, t: TypeDeclaration, wanted: () => boolean): Promise<Verdict> {
    const request = nextRequestId();
    inflight = request;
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
    if (verdict !== "unused" || !wanted() || !(await hasMarkup()) || !wanted()) return verdict;
    const named = await inMarkup(t.name);
    return named === null ? "unknown" : named ? "used" : "unused";
  }
}

const plugin = ViewPlugin.fromClass(UnusedTypesPlugin);

export const unusedTypesExtension = (): Extension => plugin;
