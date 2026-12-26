import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => ({ current: {} as Record<string, string>, delay: null as Promise<void> | null }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    call: (p: Promise<unknown>) => p,
    commands: {
      ...actual.commands,
      fsReadText: async (path: string) => {
        const { current, delay } = files;
        await delay;
        if (path in current) return current[path];
        throw new Error("notFound");
      },
    },
  };
});

import { _emitEditorEvent, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { unresolvedCatalogReferences } from "./unresolvedCatalogReferences";
import { parseCatalog, unresolvedReferences } from "./versionCatalog";

const unresolved = (text: string) =>
  unresolvedReferences(parseCatalog("", "/p/gradle/libs.versions.toml", text)).map((r) => [r.section, r.name]);

// What Gradle 9.9.4 accepts and rejects.
describe("unresolvedReferences", () => {
  it("finds missing versions of libraries and plugins, and missing bundle members", () => {
    expect(
      unresolved(`[versions]
kotlin = "2.2.0"
[libraries]
core = { module = "org.example:core", version.ref = "coreVersion" }
api = { module = "org.example:api", version = { ref = "apiVersion" } }
[bundles]
all = [
  "core",
  'missing',
]
[plugins]
jvm = { id = "org.example.jvm", version.ref = "kotlinn" }
`),
    ).toEqual([
      ["versions", "coreVersion"],
      ["versions", "apiVersion"],
      ["libraries", "missing"],
      ["versions", "kotlinn"],
    ]);
  });

  it("treats separators alike and capitals as different", () => {
    expect(
      unresolved(`[versions]
a-b = "1"
[libraries]
x-y = { module = "g:x", version.ref = "a_b" }
xx-Yy = "g:xx:1"
[bundles]
w = ["x.y", "xx-yy"]
`),
    ).toEqual([["libraries", "xx-yy"]]);
  });

  it("does not take an entry of another table for the one meant", () => {
    expect(
      unresolved(
        '[versions]\nx1 = "1"\n[libraries]\ny1 = { module = "g:y", version.ref = "y1" }\n[bundles]\nw = ["x1"]',
      ),
    ).toEqual([
      ["versions", "y1"],
      ["libraries", "x1"],
    ]);
  });

  it.each([
    ["a table header", '[versions\nkotlin = "1"\n[plugins]\njvm = { id = "j", version.ref = "kotlin" }'],
    ["a key", '[versions]\n"kotlin = "1"\n[plugins]\njvm = { id = "j", version.ref = "kotlin" }'],
    ["a line without a value", '[versions]\nkotlin\n[plugins]\njvm = { id = "j", version.ref = "kotlin" }'],
    ["the value of the version meant", '[versions]\nkotlin = \n[plugins]\njvm = { id = "j", version.ref = "kotlin" }'],
    [
      "a table written as a value",
      'versions = { kotlin = "1" }\n[plugins]\njvm = { id = "j", version.ref = "kotlin" }',
    ],
    ["the reference itself", '[plugins]\njvm = { id = "j", version.ref = "" }'],
  ])("reports nothing with %s it can't read", (_, text) => expect(unresolved(text)).toEqual([]));
});

describe("in the editor", () => {
  const PATH = "/p/gradle/libs.versions.toml";
  const TEXT = '[libraries]\ncore = { module = "g:core", version.ref = "core" }\n';
  let views: EditorView[] = [];
  const mount = (doc: string, { path = PATH, readOnly = false } = {}) => {
    const context = { path, language: "toml", doc: 1, readOnly } as EditorDocContext;
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: unresolvedCatalogReferences(context) }),
    });
    views.push(view);
    return view;
  };
  const messages = (path = PATH) => diagnosticsFor(path).map((d) => d.message);
  /** Long enough for a check after an edit. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

  beforeEach(() => {
    files.current = {};
    files.delay = null;
    useProject.setState({ project: { root: "/p" } as never });
  });
  afterEach(() => {
    views.forEach((v) => v.destroy());
    views = [];
    useProject.setState({ project: null });
  });

  it("warns on the name until its entry is added", async () => {
    const view = mount(TEXT);
    await vi.waitFor(() => expect(messages()).toEqual(["Version 'core' is not declared in this catalog"]));
    const from = TEXT.split("\n")[1]!.indexOf('"core"');
    expect(diagnosticsFor(PATH)).toMatchObject([
      { severity: "warning", range: { start: { line: 1, col: from }, end: { line: 1, col: from + 6 } } },
    ]);
    view.dispatch({ changes: { from: 0, insert: '[versions]\ncore = "1.0"\n' } });
    await vi.waitFor(() => expect(messages()).toEqual([]));
  });

  it("clears the warning with the last editor of the file", async () => {
    const [first, second] = [mount(TEXT), mount(TEXT)];
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    first.destroy();
    expect(messages()).toHaveLength(1);
    second.destroy();
    expect(messages()).toEqual([]);
    views = [];
  });

  it("keeps the warning when the settings around an included build mention the name", async () => {
    files.current["/p/shop/settings.gradle.kts"] =
      'versionCatalogs { create("tools") { from(files("logic/gradle/tools.versions.toml")); library("core", "g:aa:1") } }';
    files.current["/p/shop/logic/settings.gradle.kts"] = 'rootProject.name = "logic"';
    const path = "/p/shop/logic/gradle/tools.versions.toml";
    mount(TEXT, { path });
    await vi.waitFor(() => expect(messages(path)).toEqual(["Version 'core' is not declared in this catalog"]));
  });

  it("accepts entries the settings script adds to the catalog", async () => {
    files.current["/p/settings.gradle.kts"] =
      'dependencyResolutionManagement { versionCatalogs { create("libs") { from(files("gradle/libs.versions.toml")); version("co-re", "2") } } }';
    mount(
      '[libraries]\ncore = { module = "g:core", version.ref = "co.re" }\nweb = { module = "g:web", version.ref = "web" }\n',
    );
    await vi.waitFor(() => expect(messages()).toEqual(["Version 'web' is not declared in this catalog"]));
  });

  it("checks again when the settings script changes", async () => {
    mount(TEXT);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    files.current["/p/settings.gradle.kts"] = 'versionCatalogs { create("libs") { version("core", "2") } }';
    _emitEditorEvent({ type: "docChanged", path: "/p/settings.gradle.kts" } as never);
    await vi.waitFor(() => expect(messages()).toEqual([]));
    files.current = {};
    _emitEditorEvent({ type: "docChanged", path: "/p/settings.gradle.kts" } as never);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
  });

  it("ignores settings read before the script changed that arrive after the new ones", async () => {
    const oldRead = deferred<void>();
    files.delay = oldRead.promise;
    files.current = { "/p/settings.gradle.kts": 'versionCatalogs { create("libs") { version("core", "2") } }' };
    mount(TEXT);
    files.delay = null;
    files.current = {};
    _emitEditorEvent({ type: "docChanged", path: "/p/settings.gradle.kts" } as never);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    oldRead.resolve();
    await settle();
    expect(messages()).toHaveLength(1);
  });

  it("ignores them too when a second editor of the file has the new ones", async () => {
    const oldRead = deferred<void>();
    files.delay = oldRead.promise;
    files.current = { "/p/settings.gradle.kts": 'versionCatalogs { create("libs") { version("core", "2") } }' };
    const first = mount(TEXT);
    files.delay = null;
    files.current = {};
    _emitEditorEvent({ type: "docChanged", path: "/p/settings.gradle.kts" } as never);
    mount(TEXT);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    oldRead.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    first.destroy();
    expect(messages()).toHaveLength(1);
  });

  it("reads the project's settings for a catalog that lies in an included build", async () => {
    const path = "/p/build-logic/gradle/tools.versions.toml";
    files.current["/p/build-logic/settings.gradle.kts"] = "";
    files.current["/p/settings.gradle.kts"] =
      'versionCatalogs { create("tools") { from(files("build-logic/gradle/tools.versions.toml")); version("core", "2") } }';
    mount(TEXT.replace(/$/, 'web = { module = "g:web", version.ref = "web" }\n'), { path });
    await vi.waitFor(() => expect(messages(path)).toEqual(["Version 'web' is not declared in this catalog"]));
  });

  it("checks a catalog of another name once the settings declare it, and no other TOML file", async () => {
    files.current["/p/settings.gradle.kts"] =
      'dependencyResolutionManagement { versionCatalogs { create("tools") { from(files("deps/tools.toml")) } } }';
    mount(TEXT, { path: "/p/deps/tools.toml" });
    mount(TEXT, { path: "/p/deps/other.toml" });
    await vi.waitFor(() => expect(messages("/p/deps/tools.toml")).toHaveLength(1));
    await settle();
    expect(messages("/p/deps/other.toml")).toEqual([]);
  });

  it("leaves read-only files alone", async () => {
    mount(TEXT, { readOnly: true });
    await settle();
    expect(messages()).toEqual([]);
  });
});
