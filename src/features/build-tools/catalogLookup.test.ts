import { CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  commands: { fsReadText: vi.fn(), gradlePublishedCatalog: vi.fn() },
  onIdeEvent: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: async (p: Promise<{ status: string; data?: unknown; error?: unknown }>) => {
    const r = await p;
    if (r.status !== "ok") throw r.error;
    return r.data;
  },
  commands: ipc.commands,
  onIdeEvent: ipc.onIdeEvent,
}));

import {
  _emitEditorEvent,
  CONTRIBUTED_DEFINITION,
  CONTRIBUTED_HOVER,
  type ContributedDefinition,
  type ContributedHover,
  type EditorDocContext,
} from "@/editor/api";
import { useProject } from "@/platform/project";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { catalogLookupAt } from "./catalogLookup";
import { versionCatalogExtension } from "./versionCatalog";

/** The lookup at `|` in `text`. */
function lookup(text: string) {
  const pos = text.indexOf("|");
  return catalogLookupAt(EditorState.create({ doc: text.replace("|", "") }), pos);
}

describe("a catalog lookup by name", () => {
  it.each([
    ['libs.findLibrary("a|b-c").get()', "libraries", "ab-c"],
    ["libs.findBundle('w|eb')", "bundles", "web"],
    ['libs.findVersion( "|jvm" )', "versions", "jvm"],
    ['libs.findPlugin("a.b|")', "plugins", "a.b"],
    ['libs.findPlugin("|")', "plugins", ""],
    ['add("x", libs.findLibrary("one").get()); add("y", libs.findLibrary("t|wo").get())', "libraries", "two"],
  ])("is read from %s", (text, section, alias) => {
    expect(lookup(text)).toMatchObject({ section, alias, receiver: "libs" });
  });

  it.each([
    'libs.find|Library("a")',
    'libs.findLibrary("a").g|et()',
    'libs.findLibrary("lib-|$name")',
    'libs.findLibrary("lib-|${name}")',
    'pluginManager.findPlugin("ja|va")',
    'project.plugins.findPlugin("ja|va")',
    'project.getPluginManager().findPlugin("ja|va")',
    'project.getPlugins().findPlugin("ja|va")',
    'with(pluginManager) { findPlugin("ja|va") }',
    '// libs.findLibrary("a|")',
    '/**\n * libs.findLibrary("a|")\n */',
    '/* libs.findLibrary("a|") */',
    'repo.findLibraryByName("a|")',
  ])("isn't read from %s", (text) => {
    expect(lookup(text)).toBeNull();
  });

  it.each([
    ["inline", 'versionCatalogs.named("tools").findLibrary("a|")'],
    ["on the next line", 'extensions.getByType<VersionCatalogsExtension>()\n  .named("tools")\n  .findLibrary("a|")'],
    ["a Kotlin variable", 'val c = the<VersionCatalogsExtension>().named("tools")\nc.findLibrary("a|")'],
    ["a typed variable", 'val c: VersionCatalog = versionCatalogs.named("tools")\nc\n  .findLibrary("a|")'],
    ["a lazy variable", 'private val c by lazy { versionCatalogs.named("tools") }\nc.findLibrary("a|")'],
    ["an extension property", 'val Project.c\n  get() = versionCatalogs.named("tools")\nfun f() = c.findLibrary("a|")'],
    ["a Groovy variable", "def c = extensions.getByType(VersionCatalogsExtension).named('tools')\nc.findLibrary('a|')"],
    [
      "a Java variable",
      'VersionCatalog c = x.getByType(VersionCatalogsExtension.class).named("tools");\nc.findLibrary("a|");',
    ],
    [
      "a class argument",
      'val c = x.getByType(VersionCatalogsExtension::class.java).named("tools")\nc.findLibrary("a|")',
    ],
    [
      "a chain over lines",
      'val c =\n  extensions\n    .getByType<VersionCatalogsExtension>()\n    .named("tools")\nc.findLibrary("a|")',
    ],
    ["a line with a URL", 'maven("https://x"); versionCatalogs.named("tools").findLibrary("a|")'],
    ["a chain with a comment", 'val c = x\n  // the (catalog\n  .named("tools")\nc.findLibrary("a|")'],
    ["code, not a comment", 'val c = x.get(")").named("tools")\n// val c = x.named("old")\nc.findLibrary("a|")'],
    ["a property below", 'fun f() = c.findLibrary("a|")\nval c = versionCatalogs.named("tools")'],
    [
      "the closest variable",
      'fun a() { val c = x.named("libs") }\nfun b() { val c = x.named("tools"); c.findLibrary("a|") }\nfun d() { val c = x.named("libs") }',
    ],
  ])("knows the catalog's name from %s", (_, text) => {
    expect(lookup(text)?.catalog).toBe("tools");
  });

  it.each([
    'val c = catalog()\nval d = versionCatalogs.named("tools")\nc.findLibrary("a|")',
    'val c = catalog(project)\nversionCatalogs.named("tools").findBundle("x")\nc.findLibrary("a|")',
    'val c = catalog() // The main one.\nval d = versionCatalogs.named("tools")\nc.findLibrary("a|")',
    'fun f() { val c = x.named("tools") }\nfun g(c: VersionCatalog) = c.findLibrary("a|")',
    'void f() { VersionCatalog c = x.named("tools"); }\nvoid g(VersionCatalog c) { c.findLibrary("a|"); }',
    'fun f() { val c = catalog() }\nval d = versionCatalogs.named("tools")\nc.findLibrary("a|")',
  ])("doesn't take another catalog for the variable's: %s", (text) => {
    expect(lookup(text)).toMatchObject({ catalog: null, receiver: "c" });
  });
});

describe("in the editor", () => {
  const openFile = vi.fn(async () => {});
  let files: Record<string, string> = {};
  let views: { view: EditorView; path: string }[] = [];

  /** `|` marks the position asked about. */
  const editor = (path: string, marked: string) => {
    const ctx = { doc: 1, path, language: "", virtual: false } as unknown as EditorDocContext;
    const doc = marked.replace("|", "");
    const view = new EditorView({ state: EditorState.create({ doc, extensions: versionCatalogExtension(ctx) }) });
    views.push({ view, path });
    return { view, pos: marked.indexOf("|") };
  };
  const hover = ({ view, pos }: ReturnType<typeof editor>) =>
    view.state.languageDataAt<ContributedHover>(CONTRIBUTED_HOVER, pos)[0]?.(view.state, pos) ?? null;
  const goto = ({ view, pos }: ReturnType<typeof editor>) =>
    view.state.languageDataAt<ContributedDefinition>(CONTRIBUTED_DEFINITION, pos)[0]?.(view, pos) ?? false;
  const complete = ({ view, pos }: ReturnType<typeof editor>) =>
    view.state.languageDataAt<(c: CompletionContext) => CompletionResult | null>("openideaCompletion", pos)[0]!(
      new CompletionContext(view.state, pos, true, view),
    );
  const settled = () => new Promise((r) => setTimeout(r, 20));

  const library = (id: string) => `[libraries]\nspring-core = "${id}"\n`;
  const kotlin = (body: string) => `import org.gradle.api.Project\n\n${body}\n`;
  const PLUGIN = "/p/build-logic/convention/src/main/kotlin/Conventions.kt";

  beforeEach(() => {
    vi.clearAllMocks();
    ipc.commands.fsReadText.mockImplementation(async (path: string) =>
      path in files ? { status: "ok", data: files[path] } : { status: "error", error: { kind: "notFound" } },
    );
    useProject.setState({ project: { root: "/p" } as never });
    provideEditorService({ openFile } as unknown as EditorService);
    files = {
      "/p/settings.gradle.kts": 'pluginManagement { includeBuild("build-logic") }',
      "/p/gradle/libs.versions.toml": library("g:main:1"),
      "/p/build-logic/settings.gradle.kts": "",
      "/p/build-logic/gradle/libs.versions.toml": library("g:logic:1"),
    };
  });
  afterEach(() => {
    for (const { view, path } of views) {
      _emitEditorEvent({ type: "docClosed", doc: 1, path });
      view.destroy();
    }
    views = [];
    useProject.setState({ project: null });
  });

  it.each([
    [PLUGIN, kotlin('fun Project.f() = libs.findLibrary("spring.|core").get()')],
    ["/p/build-logic/src/main/java/Conv.java", 'import org.gradle.api.Plugin;\nlibs.findLibrary("spring|_core");'],
    ["/p/build-logic/src/main/groovy/conv.gradle", "libs.findLibrary('spring|-core').get()"],
    ["/p/buildSrc/src/main/kotlin/conv.gradle.kts", 'libs.findLibrary("spring|-core").get()'],
  ])("%s goes to the entry in the catalog of the build it is applied to", async (path, text) => {
    const at = editor(path, text);
    await vi.waitFor(() => expect(hover(at)?.markdown).toContain("`g:main` `1`"));
    const { from, to } = hover(at)!;
    expect(at.view.state.sliceDoc(from, to)).toMatch(/^spring[-_.]core$/);
    expect(goto(at)).toBe(true);
    expect(openFile).toHaveBeenCalledWith("/p/gradle/libs.versions.toml", {
      selection: { line: 1, col: 0, endLine: 1, endCol: "spring-core".length },
    });
  });

  it("uses a build script's own catalog", async () => {
    const at = editor("/p/build-logic/build.gradle.kts", 'c.findLibrary("spring|-core")');
    await vi.waitFor(() => expect(hover(at)?.markdown).toContain("`g:logic` `1`"));
  });

  it("uses the own catalog of a build that isn't included", async () => {
    files["/p/settings.gradle.kts"] = '// includeBuild("build-logic")';
    const at = editor(PLUGIN, kotlin('val x = libs.findLibrary("spring|-core")'));
    await vi.waitFor(() => expect(hover(at)?.markdown).toContain("`g:logic` `1`"));
  });

  it("finds a literal includeBuild after a computed one", async () => {
    files["/p/settings.gradle.kts"] = 'includeBuild(extra)\nincludeBuild("build-logic")';
    const at = editor(PLUGIN, kotlin('val x = libs.findLibrary("spring|-core")'));
    await vi.waitFor(() => expect(hover(at)?.markdown).toContain("`g:main` `1`"));
  });

  it("doesn't answer with an alias only the plugin's own build has", async () => {
    files["/p/build-logic/gradle/libs.versions.toml"] += 'own = "g:own:1"\n';
    const at = editor(PLUGIN, kotlin('val x = libs.findLibrary("spring|-core")'));
    await vi.waitFor(() => expect(hover(at)).not.toBeNull());
    expect(hover(editor(PLUGIN, kotlin('val x = libs.findLibrary("o|wn")')))).toBeNull();
    // Without catalogs in the including build, nothing better is known.
    delete files["/p/gradle/libs.versions.toml"];
    const other = editor("/p/build-logic/src/main/kotlin/B.kt", kotlin('val x = libs.findLibrary("o|wn")'));
    await vi.waitFor(() => expect(hover(other)?.markdown).toContain("`g:own` `1`"));
  });

  it("uses the catalog of the build a nested buildSrc belongs to", async () => {
    const at = editor(
      "/p/build-logic/buildSrc/src/main/kotlin/A.kt",
      kotlin('val x = libs.findLibrary("spring|-core")'),
    );
    await vi.waitFor(() => expect(hover(at)?.markdown).toContain("`g:logic` `1`"));
  });

  it("looks only in the catalog the lookup names", async () => {
    files["/p/settings.gradle.kts"] =
      'includeBuild("build-logic")\nversionCatalogs { create("tools") { from(files("gradle/tools.toml")) } }';
    files["/p/gradle/tools.toml"] = `${library("g:tools:1")}lint = "g:lint:1"\n`;
    const catalog = 'val c = versionCatalogs.named("libs")\n';
    const named = editor(PLUGIN, kotlin(`${catalog}val x = c.findLibrary("spring|-core")`));
    await vi.waitFor(() => expect(hover(named)?.markdown).toContain("`g:main` `1`"));
    const missing = editor(PLUGIN, kotlin(`${catalog}val x = c.findLibrary("li|nt")`));
    expect(hover(missing)).toBeNull();
    expect(goto(missing)).toBe(false);
    // Which catalog `versionCatalog` is, another file says.
    const unknown = editor(PLUGIN, kotlin('val x = versionCatalog.findLibrary("li|nt")'));
    expect(hover(unknown)?.markdown).toContain("`g:lint` `1`");
  });

  it("completes the aliases of the table looked up", async () => {
    files["/p/gradle/libs.versions.toml"] =
      '[versions]\njvm = "21"\n[libraries]\nspring-core = "g:main:1"\nfooBar = "g:foo:2"\n';
    const at = editor(PLUGIN, kotlin('val x = libs.findLibrary("spr|")'));
    await vi.waitFor(() => expect(complete(at)).not.toBeNull());
    const result = complete(at)!;
    expect(at.view.state.sliceDoc(result.from, result.to)).toBe("spr");
    expect(result.options.map((o) => [o.label, o.detail])).toEqual([
      ["spring-core", "g:main 1"],
      ["fooBar", "g:foo 2"],
    ]);
    const script = editor("/p/build.gradle", "libs.findVersion('|')");
    await vi.waitFor(() => expect(complete(script)?.options.map((o) => o.label)).toEqual(["jvm"]));
  });

  it("answers for a lookup typed after the file was opened", async () => {
    const at = editor(PLUGIN, "|");
    const text = kotlin('val x = libs.findLibrary("spring-core")');
    at.view.dispatch({ changes: { from: 0, insert: text } });
    at.pos = text.indexOf("spring");
    await vi.waitFor(() => expect(hover(at)?.markdown).toContain("`g:main` `1`"));
  });

  it("reads nothing for sources that aren't build logic", async () => {
    const at = editor("/p/app/src/main/kotlin/App.kt", 'fun f() = releases.findVersion("j|vm")');
    expect(hover(at)).toBeNull();
    expect(complete(at)).toBeNull();
    await settled();
    expect(ipc.commands.fsReadText).not.toHaveBeenCalled();
  });
});
