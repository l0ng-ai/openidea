import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  commands: { fsReadText: vi.fn(), fsReadDir: vi.fn(), gradlePublishedCatalog: vi.fn() },
  onIdeEvent: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  ipc.onIdeEvent.mockImplementation(actual.onIdeEvent);
  return {
    ...actual,
    call: async (p: Promise<{ status: string; data?: unknown; error?: unknown }>) => {
      const r = await p;
      if (r.status !== "ok") throw r.error;
      return r.data;
    },
    commands: ipc.commands,
    onIdeEvent: ipc.onIdeEvent,
  };
});

import {
  _emitEditorEvent,
  registerPendingEdits,
  CONTRIBUTED_DEFINITION,
  CONTRIBUTED_HOVER,
  type ContributedDefinition,
  type ContributedHover,
  type EditorDocContext,
} from "@/editor/api";
import { emitLocalIdeEvent, type IdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import {
  accessorSegments,
  catalogEntry,
  chainAt,
  declaredCatalogs,
  defaultCatalogName,
  describeEntry,
  hoverText,
  parseCatalog,
  readCatalogs,
  versionCatalogExtension,
} from "./versionCatalog";

const toml = `[versions]
springBoot = "3.5.16"
kotlin = "2.2.0" # comment

[libraries]
spring-boot-starter = { module = "org.springframework.boot:spring-boot-starter", version.ref = "springBoot" }
"jackson_kotlin" = "com.fasterxml.jackson.module:jackson-module-kotlin:2.19.0"
groovy.module = "org.apache.groovy:groovy"

[bundles]
web = [
  "spring-boot-starter",
  "jackson_kotlin",
]

[plugins]
kotlin-jvm = { id = "org.jetbrains.kotlin.jvm", version.ref = "kotlin" }
`;

const parse = (text: string) => parseCatalog("libs", "/p/gradle/libs.versions.toml", text);
const aliasOf = (catalog: ReturnType<typeof parse>, accessor: string) =>
  catalogEntry(catalog, accessor.split("."))?.entry.alias;

/** Files the mocked backend serves. */
let files: Record<string, string> = {};

beforeEach(() => {
  vi.clearAllMocks();
  files = {};
  ipc.commands.fsReadText.mockImplementation(async (path: string) =>
    path in files ? { status: "ok", data: files[path] } : { status: "error", error: { kind: "notFound" } },
  );
  ipc.commands.gradlePublishedCatalog.mockResolvedValue({ status: "ok", data: null });
});

describe("Gradle version catalogs", () => {
  const catalog = parse(toml);

  it("reads the aliases of each table with where they are declared", () => {
    expect(catalog.entries.map((e) => [e.section, e.alias, e.line, e.col])).toEqual([
      ["versions", "springBoot", 1, 0],
      ["versions", "kotlin", 2, 0],
      ["libraries", "spring-boot-starter", 5, 0],
      ["libraries", "jackson_kotlin", 6, 1],
      ["libraries", "groovy", 7, 0],
      ["bundles", "web", 10, 0],
      ["plugins", "kotlin-jvm", 16, 0],
    ]);
    expect(catalog.entries[1]!.source).toBe('kotlin = "2.2.0"');
  });

  it("maps build script accessors to entries the way Gradle generates them", () => {
    expect(accessorSegments("spring-boot_starter.web")).toEqual(["spring", "boot", "starter", "web"]);
    expect(aliasOf(catalog, "spring.boot.starter")).toBe("spring-boot-starter");
    expect(aliasOf(catalog, "jackson.kotlin")).toBe("jackson_kotlin");
    expect(aliasOf(catalog, "versions.springBoot.get")).toBe("springBoot");
    expect(aliasOf(catalog, "bundles.web")).toBe("web");
    expect(aliasOf(catalog, "plugins.kotlin.jvm")).toBe("kotlin-jvm");
    expect(aliasOf(catalog, "spring.web")).toBeUndefined();
    expect(aliasOf(catalog, "versions")).toBeUndefined();
  });

  it("treats -, _ and . in an alias alike, and capitals after them as the generated getter does", () => {
    const c = parse(
      '[libraries]\na-b_c = "g:1:1"\n"d.e" = "g:2:1"\nfoo-Bar = "g:3:1"\nfoo-BOM = "g:4:1"\nfooBaz = "g:5:1"\n',
    );
    expect(aliasOf(c, "a.b.c")).toBe("a-b_c");
    expect(aliasOf(c, "d.e")).toBe("d.e");
    expect(aliasOf(c, "foo.bar")).toBe("foo-Bar");
    expect(aliasOf(c, "foo.bom")).toBe("foo-BOM");
    expect(aliasOf(c, "foo.BOM")).toBe("foo-BOM");
    expect(aliasOf(c, "fooBaz")).toBe("fooBaz");
    expect(aliasOf(c, "foobaz")).toBeUndefined();
    expect(aliasOf(c, "foo.baz")).toBeUndefined();
  });

  it("tells an alias from another it is a prefix of", () => {
    const both = parse('[libraries]\nandroidx-core = "a:core:1"\nandroidx-core-ktx = "a:core-ktx:1"\n');
    expect(aliasOf(both, "androidx.core")).toBe("androidx-core");
    expect(aliasOf(both, "androidx.core.ktx")).toBe("androidx-core-ktx");
    expect(aliasOf(both, "androidx.core.asProvider")).toBe("androidx-core");
    expect(aliasOf(both, "androidx")).toBeUndefined();
    // Not declared: the shorter alias is another dependency.
    expect(aliasOf(both, "androidx.core.testing")).toBeUndefined();
  });

  it("finds the accessor chain under the caret", () => {
    const line = "    implementation(libs.spring.boot.starter)";
    expect(chainAt(line, line.indexOf("boot"))).toEqual({
      from: line.indexOf("libs"),
      to: line.indexOf(")"),
      segments: ["libs", "spring", "boot", "starter"],
    });
    expect(chainAt(line, 6)).toBeNull();
  });

  it("reads coordinates and versions in every notation", () => {
    const c = parse(`[versions]
agp = "8.7.0"
rich = { strictly = "[1.7, 1.8[", prefer = "1.7.25" }
required = { require = "4.2" }

[libraries]
short = "g:short:1.0"
module = { module = "g:module", version = "2.0" }
split = { group = "g", name = "split", version.ref = "agp" }
nested = { module = "g:nested", version = { ref = "agp" } }
inline-rich = { module = "g:rich", version = { strictly = "3.0", reject = ["3.1", "3.2"], rejectAll = true } }
by-rich = { module = "g:by-rich", version.ref = "rich" }
by-required = { module = "g:by-required", version.ref = "required" }
bom-managed = { module = "g:managed" }
dotted.module = "g:dotted"
dotted.version.ref = "agp"
missing = { module = "g:missing", version.ref = "nope" }
hash = "g:hash:1.0 #1" # a comment

[libraries.table]
group = "g"
name = "table"
version = "5.0"

[plugins]
app = { id = "com.android.application", version.ref = "agp" }
short = "org.example.plugin:1.2"
`);
    const described = Object.fromEntries(
      c.entries.filter((e) => e.section === "libraries").map((e) => [e.alias, describeEntry(c, e)]),
    );
    expect(described).toEqual({
      short: { id: "g:short", version: "1.0" },
      module: { id: "g:module", version: "2.0" },
      split: { id: "g:split", version: "8.7.0" },
      nested: { id: "g:nested", version: "8.7.0" },
      "inline-rich": { id: "g:rich", version: "strictly 3.0, reject 3.1, 3.2, rejectAll true" },
      "by-rich": { id: "g:by-rich", version: "strictly [1.7, 1.8[, prefer 1.7.25" },
      "by-required": { id: "g:by-required", version: "4.2" },
      "bom-managed": { id: "g:managed", version: undefined },
      dotted: { id: "g:dotted", version: "8.7.0" },
      missing: { id: "g:missing", version: undefined },
      hash: { id: "g:hash", version: "1.0 #1" },
      table: { id: "g:table", version: "5.0" },
    });
    const plugins = c.entries.filter((e) => e.section === "plugins").map((e) => describeEntry(c, e));
    expect(plugins).toEqual([
      { id: "com.android.application", version: "8.7.0" },
      { id: "org.example.plugin", version: "1.2" },
    ]);
    expect(c.entries.find((e) => e.alias === "dotted")!.source).toBe(
      'dotted.module = "g:dotted"\ndotted.version.ref = "agp"',
    );
    expect(c.entries.find((e) => e.alias === "table")).toMatchObject({ line: 19, col: 11 });
  });

  it("describes an entry on hover", () => {
    const hover = (accessor: string) => hoverText(catalog, catalogEntry(catalog, accessor.split("."))!.entry);
    expect(hover("spring.boot.starter")).toBe(
      [
        "`org.springframework.boot:spring-boot-starter` `3.5.16`",
        '```toml\nspring-boot-starter = { module = "org.springframework.boot:spring-boot-starter", version.ref = "springBoot" }\n```',
        "libs.versions.toml",
      ].join("\n\n"),
    );
    expect(hover("versions.kotlin")).toContain("`2.2.0`\n");
    expect(hover("bundles.web")).toContain(
      "- `org.springframework.boot:spring-boot-starter` `3.5.16`\n- `com.fasterxml.jackson.module:jackson-module-kotlin` `2.19.0`",
    );
    expect(hover("plugins.kotlin.jvm")).toContain("`org.jetbrains.kotlin.jvm` `2.2.0`");
  });

  it("normalizes reference separators but keeps case distinct from generated getter names", () => {
    const c = parse(
      [
        "[versions]",
        'core-Version = "2"',
        "[libraries]",
        'core-Api = { module="g:api", version.ref="core_Version" }',
        'wrong = { module="g:other", version.ref="core.version" }',
        "[plugins]",
        'app = { id="g.app", version.ref="core.Version" }',
        "[bundles]",
        'all = ["core_api", "core.Api"]',
      ].join("\n"),
    );
    expect(describeEntry(c, c.entries[1]!)).toEqual({ id: "g:api", version: "2" });
    expect(describeEntry(c, c.entries[2]!).version).toBeUndefined();
    expect(describeEntry(c, c.entries[3]!).version).toBe("2");
    expect(hoverText(c, c.entries[4]!)).toContain("- `core_api`");
  });

  it("decodes basic strings and multiline continuations while retaining source positions", () => {
    const source = [
      "[versions]",
      'core-version = """',
      "2.\\",
      '  1"""',
      "[libraries]",
      'dep = {module="g:dep", version.ref="core\\u002dversion"}',
      "literal = 'g:a:\\u0031'",
      "other = '''\ng:other:2'''",
      "[bundles]",
      'all = ["d\\U00000065p"]',
    ].join("\r\n");
    const c = parse(source);
    expect(describeEntry(c, c.entries[1]!)).toEqual({ id: "g:dep", version: "2.1" });
    expect(c.entries[1]!.line).toBe(5);
    expect(c.entries[1]!.source).toContain("core\\u002dversion");
    expect(describeEntry(c, c.entries[2]!).version).toBe("\\u0031");
    expect(describeEntry(c, c.entries[3]!)).toEqual({ id: "g:other", version: "2" });
    expect(c.references.map((r) => [r.name, source.slice(r.from, r.to)])).toEqual([
      ["core-version", '"core\\u002dversion"'],
      ["dep", '"d\\U00000065p"'],
    ]);
  });

  it("names a bundle member that isn't declared", () => {
    const c = parse('[bundles]\nweb = ["gone"]\n');
    expect(hoverText(c, c.entries[0]!)).toContain("- `gone`");
  });

  it.each([
    ["an unclosed string", 'broken = "g:b:1'],
    ["a missing value", "broken ="],
    ["an unclosed inline table", 'broken = { module = "g:b", version.ref = '],
    ["an unclosed array", 'broken = [\n  "a",'],
    ["text that isn't an entry", "broken"],
    ["a wrong separator", 'broken : "x"'],
    ["endless nesting", `broken = ${"[".repeat(5000)}`],
  ])("keeps the other entries usable next to %s", (_, broken) => {
    const c = parse(`[libraries]\nbefore = "g:before:1"\n${broken}\nafter = "g:after:1"\n\n[plugins]\np = "x:1"\n`);
    const aliases = c.entries.map((e) => e.alias);
    expect(aliases.filter((a) => a !== "broken")).toEqual(["before", "after", "p"]);
    const after = c.entries.find((e) => e.alias === "after")!;
    expect(describeEntry(c, after)).toEqual({ id: "g:after", version: "1" });
  });

  it("goes to an entry whose value is still being typed", () => {
    expect(parse("[versions]\nagp =\n").entries).toMatchObject([{ alias: "agp", line: 1, col: 0, value: null }]);
  });

  it("reads CRLF files, an empty file and tables that aren't the catalog's", () => {
    expect(parse('[versions]\r\na = "1"\r\nb = "2"\r\n').entries).toMatchObject([
      { alias: "a", line: 1, source: 'a = "1"' },
      { alias: "b", line: 2, source: 'b = "2"' },
    ]);
    expect(parse("").entries).toEqual([]);
    expect(parse('[metadata]\nformat.version = "1.1"\n[other]\nx = "1"\n[[libraries]]\ny = "2"\n').entries).toEqual([]);
  });
});

describe("catalogs declared in settings", () => {
  it("reads Kotlin declarations", () => {
    const settings = `dependencyResolutionManagement {
      versionCatalogs {
        create("commonLibs") { from(files("../shared/common.versions.toml")) }
        create('tools') {
          from(files('gradle/tools.versions.toml'))
        }
        create("platformLibs") { from("com.acme:platform-catalog:1.4.0") }
      }
    }`;
    expect(declaredCatalogs(settings)).toEqual([
      { name: "commonLibs", file: "../shared/common.versions.toml" },
      { name: "tools", file: "gradle/tools.versions.toml" },
      { name: "platformLibs", artifact: "com.acme:platform-catalog:1.4.0" },
    ]);
  });

  it("names a catalog after the property a Kotlin delegate declares", () => {
    const settings = `dependencyResolutionManagement {
      versionCatalogs {
        val tools by creating { from(files("gradle/deps.toml")) }
        val testing by registering {
          from(files("gradle/testing.toml"))
        }
        val typed: VersionCatalogBuilder by creating { from(files("gradle/typed.toml")) }
        val lazy: NamedDomainObjectProvider<VersionCatalogBuilder> by registering { from("com.acme:catalog:1.0") }
        val libs by getting { from(files("gradle/main.toml")) }
        val shared by existing { from(files("gradle/shared.toml")) }
      }
    }`;
    expect(declaredCatalogs(settings)).toEqual([
      { name: "tools", file: "gradle/deps.toml" },
      { name: "testing", file: "gradle/testing.toml" },
      { name: "typed", file: "gradle/typed.toml" },
      { name: "lazy", artifact: "com.acme:catalog:1.0" },
      { name: "libs", file: "gradle/main.toml" },
      { name: "shared", file: "gradle/shared.toml" },
    ]);
  });

  it("keeps a delegate without a block apart from the catalog after it", () => {
    const settings = `versionCatalogs {
      val empty by creating
      val tools by creating { from(files("tools.toml")) }
      val other = create("named") { from(files("named.toml")) }
      creating { from(files("groovy.toml")) }
    }`;
    expect(declaredCatalogs(settings)).toEqual([
      { name: "tools", file: "tools.toml" },
      { name: "named", file: "named.toml" },
      { name: "creating", file: "groovy.toml" },
    ]);
  });

  it("reads direct file and published imports alongside catalog blocks", () => {
    const settings = `dependencyResolutionManagement {
      versionCatalogs.create("tools") { from(files("gradle/deps.toml")) }
      versionCatalogs { common { from(files('gradle/common.toml')) } }
      versionCatalogs . create('platformLibs') { from("com.acme:platform-catalog:1.4.0") }
    }`;
    expect(declaredCatalogs(settings)).toEqual([
      { name: "tools", file: "gradle/deps.toml" },
      { name: "common", file: "gradle/common.toml" },
      { name: "platformLibs", artifact: "com.acme:platform-catalog:1.4.0" },
    ]);
  });

  // Gradle 9.9.4 creates the catalog for each of these.
  it.each([
    ["register", 'versionCatalogs.register("tools") { from(files("deps.toml")) }'],
    ["maybeCreate", 'versionCatalogs.maybeCreate("tools").from(files("deps.toml"))'],
    ["a lambda argument", 'versionCatalogs.create("tools", { from(files("deps.toml")) })'],
    ["a lambda argument in the block", 'versionCatalogs { create("tools", { from(files("deps.toml")) }) }'],
    ["a Groovy command", "versionCatalogs.create 'tools', { from files('deps.toml') }"],
    ["a Groovy command in the block", "versionCatalogs { register 'tools', { from files('deps.toml') } }"],
    ["a chained from", 'versionCatalogs.create("tools").from(files("deps.toml"))'],
    ["a chained from in the block", 'versionCatalogs { create("tools").from(files("deps.toml")) }'],
    ["a delegate", 'val tools by versionCatalogs.creating { from(files("deps.toml")) }'],
    ["a typed delegate", 'val tools: VersionCatalogBuilder by versionCatalogs.creating { from(files("deps.toml")) }'],
  ])("reads a catalog declared with %s", (_, declaration) => {
    const settings = `dependencyResolutionManagement {
      ${declaration}
      versionCatalogs { create("next") { from(files("next.toml")) } }
    }`;
    expect(declaredCatalogs(settings)).toEqual([
      { name: "tools", file: "deps.toml" },
      { name: "next", file: "next.toml" },
    ]);
  });

  it("keeps a chained computed import apart from the catalog after it", () => {
    const settings = `versionCatalogs {
      create("computed").from(files(path))
      create("tools").from(files("deps.toml"))
    }
    val other by configurations.creating { from(files("bad.toml")) }`;
    expect(declaredCatalogs(settings)).toEqual([{ name: "tools", file: "deps.toml" }]);
  });

  it("reads the catalog after a chained from that isn't closed yet", () => {
    const next = 'create("next") { from(files("next.toml")) }';
    expect(declaredCatalogs(`versionCatalogs { create("tools").from(files("deps.toml")\n${next} }`)).toEqual([
      { name: "tools", file: "deps.toml" },
      { name: "next", file: "next.toml" },
    ]);
    expect(declaredCatalogs(`versionCatalogs.create("tools").from(\nversionCatalogs { ${next} }`)).toEqual([
      { name: "next", file: "next.toml" },
    ]);
  });

  it("ignores direct imports in strings, comments and unrelated containers", () => {
    const settings = `
      println("""versionCatalogs.create("fake") { from(files("bad.toml")) }""")
      // versionCatalogs.create("commented") { from("g:a:1") }
      /* versionCatalogs.create("hidden") { from(files("other.toml")) } */
      configurations.create("other") { from(files("bad.toml")) }
    `;
    expect(declaredCatalogs(settings)).toEqual([]);
  });

  it("reads Groovy declarations", () => {
    const settings = `dependencyResolutionManagement {
      versionCatalogs {
        tools {
          from(files("gradle/tools.versions.toml"))
          version('x', '1')
        }
        testLibs { from files('gradle/test.versions.toml') }
      }
    }`;
    expect(declaredCatalogs(settings)).toEqual([
      { name: "tools", file: "gradle/tools.versions.toml" },
      { name: "testLibs", file: "gradle/test.versions.toml" },
    ]);
  });

  it("reads literal paths below the settings folder", () => {
    const from = (arg: string) => declaredCatalogs(`versionCatalogs { create("x") { from(${arg}) } }`);
    const file = [{ name: "x", file: "gradle/x.versions.toml" }];
    expect(from('files("$rootDir/gradle/x.versions.toml")')).toEqual(file);
    expect(from('files("${rootDir}/gradle/x.versions.toml")')).toEqual(file);
    expect(from('files(rootDir.resolve("gradle/x.versions.toml"))')).toEqual(file);
    expect(from('files(File(rootDir, "gradle/x.versions.toml"))')).toEqual(file);
    expect(from('layout.rootDirectory.files("gradle/x.versions.toml")')).toEqual(file);
  });

  it("leaves out what it can't read and what is commented out", () => {
    expect(
      declaredCatalogs(`versionCatalogs {
        create("a") { from(files(path)) }
        create("b") { from(files("$dir/b.versions.toml")) }
        create("c") { from(files(dir.resolve("c.versions.toml"))) }
        create("d") { library("x", "g:a:1") }
        // create("e") { from(files("e.versions.toml")) }
        /* create("f") { from(files("f.versions.toml")) } */
        create("g") { from(files("g.versions.toml")) } // https://example.com
      }`),
    ).toEqual([{ name: "g", file: "g.versions.toml" }]);
    expect(declaredCatalogs('tools { from(files("a.versions.toml")) }')).toEqual([]);
  });

  it("skips quoted declarations and comments without counting literal braces", () => {
    const settings = [
      'println("""versionCatalogs { fake { from(files("bad.toml")) } }""")',
      "println('defaultLibrariesExtensionName = \"wrong\"')",
      'versionCatalogs { tools { from(files("gradle/deps}.toml")) } }',
      '/* unclosed /* versionCatalogs { fake { from(files("bad.toml")) } }',
    ].join("\n");
    expect(declaredCatalogs(settings)).toEqual([{ name: "tools", file: "gradle/deps}.toml" }]);
    expect(defaultCatalogName(settings)).toBe("libs");
  });

  it("reads the default catalog's name", () => {
    expect(defaultCatalogName("")).toBe("libs");
    expect(defaultCatalogName('defaultLibrariesExtensionName = "projectLibs"')).toBe("projectLibs");
    expect(defaultCatalogName("defaultLibrariesExtensionName.set('projectLibs')")).toBe("projectLibs");
    expect(defaultCatalogName('// defaultLibrariesExtensionName = "old"')).toBe("libs");
  });
});

describe("the catalogs of a build script", () => {
  const library = (id: string) => `[libraries]\nx = "${id}"\n`;
  const found = async (script: string, root = "/p") =>
    (await readCatalogs(script, root)).catalogs.map((c) => [c.name, c.path]);

  it("reads a published catalog from where a build downloaded it", async () => {
    files = {
      "/p/settings.gradle.kts": `dependencyResolutionManagement { versionCatalogs {
        create("platformLibs") { from("com.acme:platform-catalog:1.4.0") }
        create("later") { from("com.acme:later:1.0") }
      } }`,
      "/cache/platform-catalog-1.4.0.toml": '[libraries]\nspring-core = "org.springframework:spring-core:6.2.0"\n',
    };
    ipc.commands.gradlePublishedCatalog.mockImplementation(async (coordinates: string) => ({
      status: "ok",
      data: coordinates === "com.acme:platform-catalog:1.4.0" ? "/cache/platform-catalog-1.4.0.toml" : null,
    }));
    const { catalogs, complete } = await readCatalogs("/p/build.gradle.kts", "/p");
    expect(catalogs.map((c) => [c.name, c.path])).toEqual([["platformLibs", "/cache/platform-catalog-1.4.0.toml"]]);
    expect(aliasOf(catalogs[0]!, "spring.core")).toBe("spring-core");
    // `later` isn't downloaded yet: read again next time.
    expect(complete).toBe(false);
  });

  it("asks for a published catalog with the build that imports it", async () => {
    const settings = 'versionCatalogs { create("shared") { from("com.acme:shared:1") } }';
    files = {
      "/a/settings.gradle": settings,
      "/b/settings.gradle": settings,
      "/home-a/shared.toml": library("g:a:1"),
      "/home-b/shared.toml": library("g:b:1"),
    };
    ipc.commands.gradlePublishedCatalog.mockImplementation(async (_: string, dir: string) => ({
      status: "ok",
      data: `/home-${dir === "/a" ? "a" : dir === "/b" ? "b" : "window"}/shared.toml`,
    }));
    expect(await found("/a/build.gradle", "/window")).toEqual([["shared", "/home-a/shared.toml"]]);
    expect(await found("/b/build.gradle", "/window")).toEqual([["shared", "/home-b/shared.toml"]]);
  });

  it("finds none in a build without catalogs", async () => {
    files = { "/p/settings.gradle": "" };
    expect(await found("/p/build.gradle")).toEqual([]);
  });

  it("uses the filename fallback only for named catalogs with a computed import", async () => {
    files = {
      "/p/settings.gradle.kts":
        'versionCatalogs { create("tools") { from(files("gradle/build-tools.versions.toml")) } testLibs { from(files(path)) } inline { library("abc","g:a:1") } }',
      "/p/gradle/libs.versions.toml": library("g:libs:1"),
      "/p/gradle/build-tools.versions.toml": library("g:tools:1"),
      "/p/gradle/testLibs.versions.toml": library("g:test:1"),
      "/p/gradle/spare.versions.toml": library("g:spare:1"),
      "/p/gradle/inline.versions.toml": library("g:inline:1"),
    };
    expect(await found("/p/feature/home/build.gradle.kts")).toEqual([
      ["tools", "/p/gradle/build-tools.versions.toml"],
      ["libs", "/p/gradle/libs.versions.toml"],
      ["testLibs", "/p/gradle/testLibs.versions.toml"],
    ]);
    expect(ipc.commands.fsReadDir).not.toHaveBeenCalled();
    expect(ipc.commands.fsReadText).not.toHaveBeenCalledWith("/p/gradle/spare.versions.toml");
  });

  it("never reads catalog paths on another share", async () => {
    files = { "/p/settings.gradle": 'versionCatalogs { tools { from(files("//other/share/deps.toml")) } }' };
    await found("/p/build.gradle");
    expect(ipc.commands.fsReadText).not.toHaveBeenCalledWith("//other/share/deps.toml");
    files = {
      "//host/share/p/settings.gradle": 'versionCatalogs { create("tools") { from(files("//host/share/deps.toml")) } }',
      "//host/share/deps.toml": library("g:dep:1"),
    };
    expect(await found("//host/share/p/build.gradle", "//host/share/p")).toEqual([["tools", "//host/share/deps.toml"]]);
  });

  it.each([
    "includeFlat 'other', 'svc'",
    'includeFlat("svc")',
    'project(":app").projectDir = file("../svc")',
    "project(':app').projectDir = new File(rootDir, '../svc')",
  ])("follows external subprojects mapped by %s", async (settings) => {
    files = { "/p/settings.gradle": settings, "/p/gradle/libs.versions.toml": library("g:lib:1") };
    expect(await found("/svc/build.gradle")).toEqual([["libs", "/p/gradle/libs.versions.toml"]]);
    expect(await found("/svc-other/build.gradle")).toEqual([]);
    files["/svc/settings.gradle"] = "";
    expect(await found("/svc/build.gradle")).toEqual([]);
  });

  it("uses a renamed default catalog", async () => {
    files = {
      "/p/settings.gradle": "defaultLibrariesExtensionName = 'deps'",
      "/p/gradle/libs.versions.toml": library("g:libs:1"),
    };
    expect(await found("/p/build.gradle")).toEqual([["deps", "/p/gradle/libs.versions.toml"]]);
  });

  it("keeps the catalogs of included builds apart, inside and outside the project folder", async () => {
    files = {
      "/p/settings.gradle.kts": "",
      "/p/gradle/libs.versions.toml": library("g:main:1"),
      "/p/build-logic/settings.gradle.kts": "",
      "/p/build-logic/gradle/libs.versions.toml": library("g:logic:1"),
      "/shared/settings.gradle": "",
      "/shared/gradle/libs.versions.toml": library("g:shared:1"),
    };
    expect(await found("/p/app/build.gradle.kts")).toEqual([["libs", "/p/gradle/libs.versions.toml"]]);
    expect(await found("/p/build-logic/convention/build.gradle.kts")).toEqual([
      ["libs", "/p/build-logic/gradle/libs.versions.toml"],
    ]);
    expect(await found("/shared/plugins/build.gradle")).toEqual([["libs", "/shared/gradle/libs.versions.toml"]]);
  });

  it("doesn't give a standalone build outside the project folder the project's catalog", async () => {
    files = { "/p/settings.gradle.kts": "", "/p/gradle/libs.versions.toml": library("g:main:1") };
    expect(await found("/other/build.gradle.kts")).toEqual([]);
    files["/other/gradle/libs.versions.toml"] = library("g:other:1");
    expect(await found("/other/build.gradle.kts")).toEqual([["libs", "/other/gradle/libs.versions.toml"]]);
  });

  it("gives buildSrc only the catalogs its own settings declare", async () => {
    files = { "/p/settings.gradle.kts": "", "/p/gradle/libs.versions.toml": library("g:main:1") };
    expect(await found("/p/buildSrc/build.gradle.kts")).toEqual([]);
    files["/p/buildSrc/settings.gradle.kts"] =
      'versionCatalogs { create("libs") { from(files("../gradle/libs.versions.toml")) } }';
    // Without `..`: the path the open document has.
    expect(await found("/p/buildSrc/build.gradle.kts")).toEqual([["libs", "/p/gradle/libs.versions.toml"]]);
  });
});

describe("in the editor", () => {
  const openFile = vi.fn(async () => {});
  let views: EditorView[] = [];

  const editor = (path: string, doc: string) => {
    const ctx = { doc: 1, path, language: "kotlin", virtual: false } as unknown as EditorDocContext;
    const view = new EditorView({ state: EditorState.create({ doc, extensions: versionCatalogExtension(ctx) }) });
    views.push(view);
    return view;
  };
  const hoverAt = (view: EditorView, pos: number) =>
    view.state.languageDataAt<ContributedHover>(CONTRIBUTED_HOVER, pos)[0]?.(view.state, pos) ?? null;
  const goto = (view: EditorView, pos: number) =>
    view.state.languageDataAt<ContributedDefinition>(CONTRIBUTED_DEFINITION, pos)[0]?.(view, pos) ?? false;

  beforeEach(() => {
    useProject.setState({ project: { root: "/p" } as never });
    provideEditorService({ openFile } as unknown as EditorService);
    files = { "/p/settings.gradle.kts": "", "/p/gradle/libs.versions.toml": toml };
  });
  afterEach(() => {
    for (const path of ["/p/build.gradle.kts", "/p/build.gradle", "/p/gradle/deps.toml", "/shared/deps.toml"])
      _emitEditorEvent({ type: "docClosed", doc: 1, path });
    views.forEach((v) => v.destroy());
    views = [];
    useProject.setState({ project: null });
    vi.useRealTimers();
  });

  it("does nothing for files that aren't Gradle's", () => {
    const ctx = (path: string) => ({ path, virtual: false }) as unknown as EditorDocContext;
    for (const path of ["/p/pom.xml", "/p/index.ts", "/p/gradle.properties"])
      expect(versionCatalogExtension(ctx(path))).toEqual([]);
    const app = 'class App { val x = repo.findVersion("kotlin") }';
    expect(hoverAt(editor("/p/src/App.kt", app), app.indexOf("kotlin"))).toBeNull();
    const unrelated = editor("/p/Cargo.toml", toml);
    expect(hoverAt(unrelated, toml.indexOf('"springBoot"') + 2)).toBeNull();
    expect(goto(unrelated, toml.indexOf('"springBoot"') + 2)).toBe(false);
    expect(versionCatalogExtension(ctx("/p/gradle/libs.versions.toml"))).not.toEqual([]);
    expect(ipc.onIdeEvent).not.toHaveBeenCalled();
    expect(ipc.commands.fsReadText).not.toHaveBeenCalled();
    expect(ipc.commands.fsReadDir).not.toHaveBeenCalled();
  });

  it.each([
    ["/p/build.gradle.kts", "    /* 日本語 😀 */ implementation(libs.spring.boot.starter)"],
    ["/p/build.gradle", "    /* 日本語 😀 */ implementation libs.spring.boot.starter"],
  ])("answers on every segment of an accessor in %s", async (path, line) => {
    const view = editor(path, `dependencies {\n${line}\n}`);
    const from = view.state.doc.line(2).from + line.indexOf("libs");
    const to = from + "libs.spring.boot.starter".length;
    await vi.waitFor(() => expect(hoverAt(view, from)).not.toBeNull());
    for (const segment of ["libs", "spring", "boot", "starter"]) {
      const pos = view.state.doc.line(2).from + line.indexOf(segment) + 1;
      expect(hoverAt(view, pos)).toMatchObject({ from, to });
      openFile.mockClear();
      expect(goto(view, pos)).toBe(true);
      expect(openFile).toHaveBeenCalledWith("/p/gradle/libs.versions.toml", {
        selection: { line: 5, col: 0, endLine: 5, endCol: "spring-boot-starter".length },
      });
    }
    expect(goto(view, from - 5)).toBe(false);
  });

  it("leaves a provider's own members to the language server", async () => {
    const line = "val v = libs.versions.kotlin.get()";
    const view = editor("/p/build.gradle.kts", line);
    await vi.waitFor(() => expect(hoverAt(view, line.indexOf("kotlin"))).not.toBeNull());
    expect(hoverAt(view, line.indexOf("kotlin"))).toMatchObject({ from: 8, to: line.indexOf(".get") });
    expect(hoverAt(view, line.indexOf("get") + 1)).toBeNull();
    expect(goto(view, line.indexOf("get") + 1)).toBe(false);
  });

  it("uses catalog text that isn't saved yet", async () => {
    const view = editor("/p/build.gradle.kts", "libs.spring.boot.starter");
    await vi.waitFor(() => expect(hoverAt(view, 8)?.markdown).toContain("3.5.16"));
    // The backend answers reads of an open document with its current text.
    files["/p/gradle/libs.versions.toml"] = `# 版本\n${toml.replace("3.5.16", "4.0.0")}`;
    _emitEditorEvent({
      type: "docChanged",
      doc: 2,
      path: "/p/gradle/libs.versions.toml",
      baseVersion: 1,
      version: 2,
      changes: [],
    });
    await vi.waitFor(() => expect(hoverAt(view, 8)?.markdown).toContain("4.0.0"));
    goto(view, 8);
    expect(openFile).toHaveBeenLastCalledWith(
      "/p/gradle/libs.versions.toml",
      expect.objectContaining({ selection: expect.objectContaining({ line: 6 }) }),
    );
  });

  it("tracks custom TOML imports including unsaved edits without waiting for unrelated queues", async () => {
    const path = "/p/gradle/deps.toml";
    files["/p/settings.gradle.kts"] = 'versionCatalogs.create("tools") { from(files("gradle/deps.toml")) }';
    files[path] = toml;
    const cat = editor(path, toml);
    const script = editor("/p/build.gradle.kts", "tools.spring.boot.starter");
    await vi.waitFor(() => expect(hoverAt(script, 8)?.markdown).toContain("3.5.16"));
    expect(goto(cat, toml.indexOf('"springBoot"') + 2)).toBe(true);
    const unregister = registerPendingEdits(() => new Promise<void>(() => {}));
    try {
      files[path] = toml.replace("3.5.16", "4.0.1");
      _emitEditorEvent({ type: "docChanged", doc: 2, path, baseVersion: 1, version: 2, changes: [] });
      await vi.waitFor(() => expect(hoverAt(script, 8)?.markdown).toContain("4.0.1"));
      files["/p/settings.gradle.kts"] = "";
      _emitEditorEvent({
        type: "docChanged",
        doc: 3,
        path: "/p/settings.gradle.kts",
        baseVersion: 1,
        version: 2,
        changes: [],
      });
      await vi.waitFor(() => expect(hoverAt(script, 8)).toBeNull());
      expect(goto(cat, toml.indexOf('"springBoot"') + 2)).toBe(false);
    } finally {
      unregister();
    }
  });

  it.each<[string, IdeEvent]>([
    ["projects are attached or removed", { type: "projectRootsChanged", root: "/p" }],
    ["the Gradle home changes", { type: "settingsChanged", key: "languages.java.gradle.userHome" }],
    ["a settings file is edited", { type: "settingsChanged", key: "languages" }],
  ])("looks a published catalog up again when %s", async (_, event) => {
    files["/p/settings.gradle.kts"] = 'versionCatalogs { create("libs") { from("com.acme:shared:1") } }';
    files["/member/shared.toml"] = toml;
    files["/window/shared.toml"] = toml.replace("3.5.16", "4.0.0");
    let home = "/member";
    ipc.commands.gradlePublishedCatalog.mockImplementation(async () => ({ status: "ok", data: `${home}/shared.toml` }));
    const view = editor("/p/build.gradle.kts", "libs.spring.boot.starter");
    await vi.waitFor(() => expect(hoverAt(view, 8)?.markdown).toContain("3.5.16"));
    home = "/window";
    emitLocalIdeEvent(event);
    await vi.waitFor(() => expect(hoverAt(view, 8)?.markdown).toContain("4.0.0"));
  });

  it("reads a burst of edits once, and nothing for other documents", async () => {
    const view = editor("/p/build.gradle.kts", "libs.spring.boot.starter");
    await vi.waitFor(() => expect(hoverAt(view, 8)).not.toBeNull());
    vi.useFakeTimers();
    ipc.commands.fsReadText.mockClear();
    const edit = (path: string) =>
      _emitEditorEvent({ type: "docChanged", doc: 2, path, baseVersion: 1, version: 2, changes: [] });
    edit("/p/src/App.kt");
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.commands.fsReadText).not.toHaveBeenCalled();
    for (let i = 0; i < 5; i++) edit("/p/gradle/libs.versions.toml");
    await vi.advanceTimersByTimeAsync(1000);
    const reads = ipc.commands.fsReadText.mock.calls.filter(([p]) => p === "/p/gradle/libs.versions.toml");
    expect(reads).toHaveLength(1);
  });

  it("selects the raw spelling of an escaped key and ignores a wrong-case reference", () => {
    const text =
      '[versions]\n"lib\\u002dApi" = "2"\n[libraries]\nlib.version.ref = "lib\\u005fApi"\nwrong.version.ref = "lib_api"';
    const cat = editor("/p/gradle/libs.versions.toml", text);
    expect(goto(cat, text.indexOf("005f"))).toBe(true);
    const { from, to } = cat.state.selection.main;
    expect(cat.state.sliceDoc(from, to)).toBe("lib\\u002dApi");
    expect(goto(cat, text.indexOf("lib_api"))).toBe(false);
  });

  it("recognizes a settings-declared catalog with an arbitrary file name without a build script", async () => {
    const path = "/p/gradle/deps.toml";
    files["/p/settings.gradle.kts"] = 'versionCatalogs.create("tools") { from(files("gradle/deps.toml")) }';
    files[path] = toml;
    const cat = editor(path, toml);
    const refPos = toml.indexOf('"springBoot"') + 1;
    await vi.waitFor(() => expect(goto(cat, refPos)).toBe(true));
    expect(hoverAt(cat, refPos)?.markdown).toContain("3.5.16");
  });

  it("recognizes a catalog outside the project root declared by root settings", async () => {
    const path = "/shared/deps.toml";
    files["/p/settings.gradle.kts"] = 'versionCatalogs { create("shared") { from(files("../shared/deps.toml")) } }';
    files[path] = toml;
    const cat = editor(path, toml);
    const refPos = toml.indexOf('"springBoot"') + 1;
    await vi.waitFor(() => expect(goto(cat, refPos)).toBe(true));
  });

  it("completes catalog references and build script accessors", async () => {
    const script = editor("/p/build.gradle.kts", "libs.spring.boot.starter");
    await vi.waitFor(() => expect(hoverAt(script, 8)).not.toBeNull());
    script.dispatch({ changes: { from: 0, to: script.state.doc.length, insert: "libs.vers" } });
    const complete = (view: EditorView, pos: number) =>
      view.state.languageDataAt<(ctx: CompletionContext) => { from: number; options: { label: string }[] } | null>(
        "openideaCompletion",
        pos,
      )[0]!(new CompletionContext(view.state, pos, true, view));
    const accessors = complete(script, "libs.vers".length);
    expect(accessors).toMatchObject({ from: 0 });
    expect(accessors?.options.map((o) => o.label)).toEqual(
      expect.arrayContaining([
        "libs.spring.boot.starter",
        "libs.versions.springBoot",
        "libs.versions.kotlin",
        "libs.bundles.web",
        "libs.plugins.kotlin.jvm",
      ]),
    );

    const text = [
      "[versions]",
      'spring-boot = "3.5.16"',
      'kotlin = "2.2.0"',
      "[libraries]",
      'starter = { module = "g:starter", version.ref = "" }',
      "",
      "[bundles]",
      'web = [""]',
    ].join("\n");
    const cat = editor("/p/gradle/libs.versions.toml", text);
    const refPos = text.indexOf('version.ref = ""') + 'version.ref = "'.length;
    const refs = complete(cat, refPos);
    expect(refs).toMatchObject({ from: refPos, to: refPos });
    expect(refs?.options.map((o) => o.label)).toEqual(expect.arrayContaining(["spring-boot", "kotlin"]));
    const bundlePos = text.indexOf('[""') + 2;
    const members = complete(cat, bundlePos);
    expect(members?.options.map((o) => o.label)).toContain("starter");
  });

  it("follows version references and bundle members inside a catalog", () => {
    const text = `[versions]
spring-boot = "3.5.16"
[libraries]
starter = { module = "g:starter", version.ref = "spring_boot" } # 日本語 "spring_boot"
gone = { module = "g:gone", version = { ref = "nope" } }
[bundles]
web = ["starter", "missing"]
`;
    const view = editor("/p/gradle/libs.versions.toml", text);
    const selected = () => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to);
    expect(goto(view, text.indexOf('"spring_boot"') + 3)).toBe(true);
    expect(selected()).toBe("spring-boot");
    expect(goto(view, text.indexOf('"starter"') + 1)).toBe(true);
    expect(selected()).toBe("starter");
    expect(hoverAt(view, text.indexOf('"starter"') + 1)?.markdown).toContain("`g:starter` `3.5.16`");
    expect(goto(view, text.indexOf("nope"))).toBe(false);
    expect(goto(view, text.indexOf("missing"))).toBe(false);
    expect(goto(view, text.lastIndexOf("spring_boot"))).toBe(false);
    expect(goto(view, text.indexOf("g:starter"))).toBe(false);
  });
});
