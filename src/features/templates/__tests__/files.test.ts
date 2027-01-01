import { describe, expect, it } from "vitest";
import {
  blockScopedNamespace,
  caretAfterReformat,
  csprojFileScoped,
  csprojRootNamespace,
  inferCsharpNamespace,
  expandIncludes,
  fragmentResolver,
  composerPsr4,
  inferGoPackage,
  inferJvmPackage,
  inferPhpNamespace,
  planFile,
  reformatsOnCreate,
  renderFileTemplate,
  styleName,
  withKind,
} from "../files/model";
import { BUILTIN_FILE_TEMPLATES } from "../files/builtins";

const tpl = (id: string) => BUILTIN_FILE_TEMPLATES.find((t) => t.id === id)!;

describe("package inference", () => {
  it("uses the path below JVM source roots", () => {
    expect(inferJvmPackage("/p/src/main/kotlin/com/acme", "/p")).toBe("com.acme");
    expect(inferJvmPackage("/p/app/src/test/java/org/x/util", "/p")).toBe("org.x.util");
    expect(inferJvmPackage("/p/shared/src/commonMain/kotlin/io/k", "/p")).toBe("io.k");
    expect(inferJvmPackage("/p/src/com/acme", "/p")).toBe("com.acme");
    expect(inferJvmPackage("/p/src/main/java", "/p")).toBe("");
    expect(inferJvmPackage("/p/docs", "/p")).toBe("");
    expect(inferJvmPackage("/p/src/main/java/my-app/x", "/p")).toBe("my_app.x");
    expect(inferJvmPackage("/p/src/main/java/1bad", "/p")).toBe("");
  });

  it("counts from the nearest source root when roots are known", () => {
    // A custom root (`<sourceDirectory>gen</sourceDirectory>`, Mark Directory as Sources Root).
    expect(inferJvmPackage("/p/gen/com/acme", "/p", ["gen"])).toBe("com.acme");
    expect(inferJvmPackage("/p/gen", "/p", ["gen"])).toBe("");
    // Innermost root wins; conventions apply outside every root.
    expect(inferJvmPackage("/p/src/x/y/z", "/p", ["src", "src/x"])).toBe("y.z");
    expect(inferJvmPackage("/p/src/main/java/a/b", "/p", ["lib"])).toBe("a.b");
    expect(inferJvmPackage("/p/gens/a", "/p", ["gen"])).toBe("");
  });

  it("infers Go packages", () => {
    expect(inferGoPackage("/p/internal/store", "/p")).toBe("store");
    expect(inferGoPackage("/p/cmd/server", "/p")).toBe("main");
    expect(inferGoPackage("/p/pkg/http-util", "/p")).toBe("httputil");
    expect(inferGoPackage("/p/pkg/x", "/p", "xsvc")).toBe("xsvc");
  });

  it("names a command's own Go packages after their folders", () => {
    expect(inferGoPackage("/p/cmd/app/internal/config", "/p")).toBe("config");
    expect(inferGoPackage("/p/cmd/app/internal", "/p")).toBe("internal");
    expect(inferGoPackage("/p/cmd/internal/flags", "/p")).toBe("flags");
    expect(inferGoPackage("/p/cmd/app/config", "/p", null, "", true)).toBe("config");
    expect(inferGoPackage("/p/cmd/app/config", "/p", "main", "", true)).toBe("main");
    // The next major version of the command itself.
    expect(inferGoPackage("/p/cmd/app/v2", "/p", null, "module example.com/cmd/app/v2\n", true)).toBe("main");
    // Without a command above it the folder may be the command.
    expect(inferGoPackage("/p/cmd/tools/lint", "/p")).toBe("main");
    expect(inferGoPackage("/p/internal/cmd/app", "/p")).toBe("main");
    expect(inferGoPackage("/p/cmd/app/internal/cmd/gen", "/p")).toBe("main");
    expect(inferGoPackage("/p/cmd/internals/app", "/p")).toBe("main");
  });

  it("names the Go package of a major version folder after its module", () => {
    const infer = (dir: string, goMod?: string) => inferGoPackage(dir, "/p", null, goMod);
    expect(infer("/p/foo/v3", "module example.com/foo/v3\n\ngo 1.24\n")).toBe("foo");
    expect(infer("/p/v2", "// Deprecated: use v3\r\nmodule example.com/http-util/v2 // v2\r\n")).toBe("httputil");
    expect(infer("/p/foo/v10", 'module "example.com/foo/v10"')).toBe("foo");
    // The folder name stays when the module path gives no usable name.
    expect(infer("/p/type/v2", "module example.com/type/v2\n")).toBe("v2");
    expect(infer("/p/v2", "module example.com/2fa/v2\n")).toBe("v2");
    expect(infer("/p/v2", "module example.com/v2\n")).toBe("v2");
    // Without a module of its own the folder is an API version, whose package is `v2`.
    expect(infer("/p/api/v2")).toBe("v2");
    expect(infer("/p/api/v2", "module example.com/api\n")).toBe("v2");
    expect(infer("/p/api/v2", "module example.com/api/v3\n")).toBe("v2");
    expect(infer("/p/client", "module example.com/foo/v3\n")).toBe("client");
    expect(infer("/p/v2", "module v2\n")).toBe("v2");
    expect(inferGoPackage("/p/foo/v3", "/p", "bar", "module example.com/foo/v3\n")).toBe("bar");
  });

  it("never names a Go package with a keyword", () => {
    expect(inferGoPackage("/p/internal/type", "/p")).toBe("main");
    expect(inferGoPackage("/p/go", "/p/go")).toBe("main");
    expect(inferGoPackage("/p/Default", "/p")).toBe("main");
    expect(inferGoPackage("/p/types", "/p")).toBe("types");
    // Predeclared names are ordinary identifiers.
    expect(inferGoPackage("/p/string", "/p")).toBe("string");
  });
});

describe("file naming", () => {
  it("applies styles and extensions", () => {
    expect(styleName("UserService", "snake")).toBe("user_service");
    expect(styleName("user service", "pascal")).toBe("UserService");
    // Letters of other scripts are kept, never dropped as separators.
    expect(styleName("战车DaPo", "pascal")).toBe("战车DaPo");
    expect(styleName("TotalOneLunBattle02玩家角色Op", "pascal")).toBe("TotalOneLunBattle02玩家角色Op");
    expect(styleName("测试 battle", "pascal")).toBe("测试Battle");
    expect(styleName("Ärger mit Öl", "pascal")).toBe("ÄrgerMitÖl");
    expect(styleName("战车DaPo", "snake")).toBe("战车_da_po");
    expect(styleName("Über Uns", "kebab")).toBe("über-uns");
    expect(planFile(tpl("rust"), "/p/src", "HttpClient")?.path).toBe("/p/src/http_client.rs");
    expect(planFile(tpl("zig"), "/p/src", "HttpServer")?.path).toBe("/p/src/http_server.zig");
    expect(planFile(tpl("tsx"), "/p/src", "user-card.tsx")?.path).toBe("/p/src/UserCard.tsx");
    expect(planFile(tpl("java"), "/p/src/main/java", "com.acme.Foo")).toMatchObject({
      path: "/p/src/main/java/com/acme/Foo.java",
      directory: "/p/src/main/java/com/acme",
      name: "Foo",
    });
    expect(planFile(tpl("file"), "/p", "notes/todo.txt")?.path).toBe("/p/notes/todo.txt");
    expect(planFile(tpl("file"), "/p", "  ")).toBeNull();
    expect(planFile(tpl("file"), "/p", "../x")).toBeNull();
  });

  it("lets a kind pick the extension (Stylesheet › SCSS)", () => {
    const css = tpl("stylesheet");
    const kind = (id: string) => css.kinds.find((k) => k.id === id);
    expect(planFile(withKind(css, kind("css")), "/p/web", "main")?.path).toBe("/p/web/main.css");
    expect(planFile(withKind(css, kind("scss")), "/p/web", "main")?.path).toBe("/p/web/main.scss");
    expect(planFile(withKind(css, kind("less")), "/p/web", "main.less")?.path).toBe("/p/web/main.less");
    expect(withKind(css, kind("css"))).toBe(css);
  });

  it("prefills fixed names (Dockerfile, .editorconfig, .gitignore, go.mod)", () => {
    for (const [id, name] of [
      ["dockerfile", "Dockerfile"],
      ["editorconfig", ".editorconfig"],
      ["gitignore", ".gitignore"],
      ["go-mod", "go"],
    ] as const) {
      const t = tpl(id);
      expect(t.defaultName).toBe(name);
      const ext = t.extension ? `.${t.extension}` : "";
      expect(planFile(t, "/p", t.defaultName!)?.path).toBe(`/p/${name}${ext}`);
    }
  });

  it("renders a Zig test block from the Test file kind", () => {
    const test = tpl("zig").kinds.find((k) => k.id === "test")!;
    const { text } = renderFileTemplate(test.body, { name: "http_server", fileName: "http_server.zig" });
    expect(text.trim()).toBe('test "http_server" {\n    \n}');
  });

  it("offers IDEA's common file kinds", () => {
    const ids = BUILTIN_FILE_TEMPLATES.map((t) => t.id);
    for (const id of ["stylesheet", "dockerfile", "editorconfig", "json", "yaml", "toml", "shell", "gitignore"])
      expect(ids).toContain(id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("ships a Jupyter Notebook template that the notebook editor accepts", () => {
    const jupyter = tpl("jupyter");
    expect(jupyter).toMatchObject({ extension: "ipynb", icon: "file-jupyter", nameStyle: "asis" });
    expect(jupyter.enabled).not.toBe(false);
    for (const kind of jupyter.kinds) {
      const { text } = renderFileTemplate(kind.body, { name: "analysis", fileName: "analysis.ipynb" });
      const notebook = JSON.parse(text);
      // The rules of the backend's validate_notebook.
      expect(notebook.nbformat).toBe(4);
      expect(Number.isInteger(notebook.nbformat_minor)).toBe(true);
      expect(notebook.metadata).toEqual(expect.any(Object));
      expect(Array.isArray(notebook.cells)).toBe(true);
      for (const cell of notebook.cells as Array<Record<string, unknown>>) {
        expect(typeof cell.cell_type).toBe("string");
        expect(cell.metadata).toEqual(expect.any(Object));
        expect(cell.source).toEqual(expect.any(Array));
      }
    }
  });

  it("names the titled notebook after the file", () => {
    const titled = tpl("jupyter").kinds.find((k) => k.id === "titled")!;
    const { text } = renderFileTemplate(titled.body, { name: "report", fileName: "report.ipynb" });
    expect(JSON.parse(text).cells[0]).toMatchObject({
      cell_type: "markdown",
      source: ["# report"],
    });
  });

  it("plans the notebook file name from the entered name", () => {
    expect(planFile(tpl("jupyter"), "/p/notebooks", "analysis")?.path).toBe("/p/notebooks/analysis.ipynb");
    expect(planFile(tpl("jupyter"), "/p", "analysis.ipynb")?.path).toBe("/p/analysis.ipynb");
  });

  it("renders Unity assembly definitions with the standard fields and the file name", () => {
    const asmdef = tpl("asmdef");
    expect(asmdef).toMatchObject({ extension: "asmdef", icon: "file-json", nameStyle: "asis" });
    expect(planFile(asmdef, "/p/Assets/Core", "Game.Core")).toMatchObject({
      path: "/p/Assets/Core/Game.Core.asmdef",
      name: "Game.Core",
      fileName: "Game.Core.asmdef",
    });
    expect(planFile(asmdef, "/p/Assets/Core", "Game.Core.asmdef")?.path).toBe("/p/Assets/Core/Game.Core.asmdef");
    const kind = asmdef.kinds.find((k) => k.id === "assembly-definition")!;
    const plan = planFile(asmdef, "/p/Assets/Core", "Game.Core")!;
    const { text, caret } = renderFileTemplate(kind.body, { name: plan.name, fileName: plan.fileName });
    expect(text).toContain('  "name": "Game.Core",\n');
    expect(text).toContain('  "references": [],\n');
    expect(text.endsWith("\n")).toBe(true);
    expect(text.slice(caret)).toBe(
      '],\n  "includePlatforms": [],\n  "excludePlatforms": [],\n  "allowUnsafeCode": false,\n  "overrideReferences": false,\n  "precompiledReferences": [],\n  "autoReferenced": true,\n  "defineConstraints": [],\n  "versionDefines": [],\n  "noEngineReferences": false\n}\n',
    );
    expect(JSON.parse(text)).toEqual({
      name: "Game.Core",
      rootNamespace: "",
      references: [],
      includePlatforms: [],
      excludePlatforms: [],
      allowUnsafeCode: false,
      overrideReferences: false,
      precompiledReferences: [],
      autoReferenced: true,
      defineConstraints: [],
      versionDefines: [],
      noEngineReferences: false,
    });
  });

  it("renders Unity assembly references with the file name as the default reference", () => {
    const asmref = tpl("asmref");
    expect(asmref).toMatchObject({ extension: "asmref", icon: "file-json", nameStyle: "asis" });
    expect(planFile(asmref, "/p/Assets/Core", "Game.Core")).toMatchObject({
      path: "/p/Assets/Core/Game.Core.asmref",
      name: "Game.Core",
      fileName: "Game.Core.asmref",
    });
    expect(planFile(asmref, "/p/Assets/Core", "Game.Core.asmref")?.path).toBe("/p/Assets/Core/Game.Core.asmref");
    const kind = asmref.kinds.find((k) => k.id === "assembly-reference")!;
    const plan = planFile(asmref, "/p/Assets/Core", "Game.Core")!;
    const { text, caret } = renderFileTemplate(kind.body, { name: plan.name, fileName: plan.fileName });
    expect(text).toBe('{\n  "reference": "Game.Core"\n}\n');
    expect(caret).toBe(text.indexOf("\n}\n"));
    expect(JSON.parse(text)).toEqual({ reference: "Game.Core" });
  });
});

describe("PHP namespaces", () => {
  const psr4 = composerPsr4(
    JSON.stringify({
      autoload: { "psr-4": { "App\\": "src/", "Legacy\\": ["src/legacy/", "lib"] } },
      "autoload-dev": { "psr-4": { "App\\Tests\\": "./tests" } },
    }),
  );

  it("reads autoload and autoload-dev PSR-4 maps", () => {
    expect(psr4).toEqual([
      ["App\\", "src"],
      ["Legacy\\", "src/legacy"],
      ["Legacy\\", "lib"],
      ["App\\Tests\\", "tests"],
    ]);
    expect(composerPsr4("{ not json")).toEqual([]);
  });

  it("uses the longest mapped folder and adds the folders below it", () => {
    expect(inferPhpNamespace("/src/Http", psr4)).toBe("App\\Http");
    expect(inferPhpNamespace("/src", psr4)).toBe("App");
    expect(inferPhpNamespace("/src/legacy/Billing", psr4)).toBe("Legacy\\Billing");
    expect(inferPhpNamespace("/tests/Service", psr4)).toBe("App\\Tests\\Service");
    expect(inferPhpNamespace("/config", psr4)).toBe("");
    expect(inferPhpNamespace("/src/my-dir", psr4)).toBe("");
    expect(inferPhpNamespace("/x", [["", ""]])).toBe("x");
  });

  it("writes the namespace into PHP classes, and leaves it out without one", () => {
    const kinds = tpl("php-class").kinds;
    const cls = renderFileTemplate(kinds[0]!.body, {
      name: "UserController",
      fileName: "UserController.php",
      packageName: "App\\Http",
    });
    expect(cls.text).toBe("<?php\n\nnamespace App\\Http;\n\nclass UserController\n{\n    \n}\n");
    const bare = renderFileTemplate(kinds[0]!.body, { name: "Foo", fileName: "Foo.php" });
    expect(bare.text).toBe("<?php\n\nclass Foo\n{\n    \n}\n");
    const test = renderFileTemplate(kinds.find((k) => k.id === "test")!.body, {
      name: "MailerTest",
      fileName: "MailerTest.php",
      packageName: "App\\Tests\\Service",
    });
    expect(test.text).toBe(
      "<?php\n\nnamespace App\\Tests\\Service;\n\nuse PHPUnit\\Framework\\TestCase;\n\nfinal class MailerTest extends TestCase\n{\n    public function testSomething(): void\n    {\n        \n    }\n}\n",
    );
    expect(renderFileTemplate(tpl("php").kinds[0]!.body, { name: "bootstrap", fileName: "bootstrap.php" }).text).toBe(
      "<?php\n\n\n",
    );
  });
});

describe("C# namespaces", () => {
  const project = (properties: string, rest = "") =>
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>${properties}</PropertyGroup>${rest}</Project>`;

  it("come from the project's root namespace and the folders below the .csproj", () => {
    expect(csprojRootNamespace('<Project Sdk="Microsoft.NET.Sdk"></Project>', "My.App.csproj")).toBe("My.App");
    expect(csprojRootNamespace(project("<RootNamespace>Acme.Shop</RootNamespace>"), "Web.csproj")).toBe("Acme.Shop");
    expect(csprojRootNamespace(project("<RootNamespace></RootNamespace>"), "Web.csproj")).toBe("Web");
    expect(csprojRootNamespace("", "my-app.csproj")).toBe("my_app");
    expect(inferCsharpNamespace("/Services/Billing", "Acme.Shop")).toBe("Acme.Shop.Services.Billing");
    expect(inferCsharpNamespace("", "Acme.Shop")).toBe("Acme.Shop");
    expect(inferCsharpNamespace("/2024-data", "App")).toBe("App._2024_data");
  });

  // Expected values are what `dotnet msbuild -getProperty:RootNamespace` prints.
  it.each([
    ["My Shop", '<RootNamespace>$(MSBuildProjectName.Replace(" ", "_"))</RootNamespace>', "My_Shop"],
    ["Repl", `<RootNamespace>$(MSBuildProjectName.Replace('Repl','X').Replace("X", "Y"))</RootNamespace>`, "Y"],
    ["Billing", "<RootNamespace>Acme.$(MSBuildProjectName)</RootNamespace>", "Acme.Billing"],
    ["Web", "<RootNamespace>$(AssemblyName)</RootNamespace>", "Web"],
    ["Web", "<AssemblyName>Acme.Web</AssemblyName><RootNamespace>$(AssemblyName)</RootNamespace>", "Acme.Web"],
    ["Web", "<RootNamespace>$(AssemblyName)</RootNamespace><AssemblyName>Acme.Web</AssemblyName>", "Web"],
    ["Core", "<Company>Contoso</Company><rootnamespace>$(company).Core</rootnamespace>", "Contoso.Core"],
    ["Core", "<RootNamespace>A</RootNamespace><RootNamespace>$(RootNamespace).B</RootNamespace>", "A.B"],
    ["Core", "<!-- <RootNamespace>Old</RootNamespace>\n--><RootNamespace>New</RootNamespace>", "New"],
    ["Core", "<!-- <RootNamespace>Old</RootNamespace> -->", "Core"],
    ["Core", "<RootNamespace>Acme.$(RootNamespace)</RootNamespace>", "Acme.Core"],
  ])("evaluate the MSBuild properties of %s.csproj: %s", (name, properties, namespace) => {
    expect(csprojRootNamespace(project(properties), `${name}.csproj`)).toBe(namespace);
  });

  it.each([
    "<PropertyGroup Condition=\"'$(Foo)' == '1'\"><RootNamespace>B</RootNamespace></PropertyGroup>",
    "<PropertyGroup><RootNamespace Condition=\"'$(Foo)' == '1'\">B</RootNamespace></PropertyGroup>",
    "<Choose><When Condition=\"'$(Foo)' == '1'\"><PropertyGroup><RootNamespace>B</RootNamespace></PropertyGroup></When></Choose>",
    '<Target Name="T"><PropertyGroup><RootNamespace>B</RootNamespace></PropertyGroup></Target>',
    '<ItemGroup><Item Include="x"><RootNamespace>B</RootNamespace></Item></ItemGroup>',
  ])("skip what isn't, or may not be, a property of the project: %s", (rest) => {
    expect(csprojRootNamespace(project("<RootNamespace>A</RootNamespace>", rest), "Web.csproj")).toBe("A");
  });

  it.each([
    "<PropertyGroup Condition=\"'$(TargetFramework)' != ''\"><RootNamespace>A</RootNamespace></PropertyGroup>",
    "<PropertyGroup><RootNamespace Condition=\"'$(RootNamespace)' == ''\">A</RootNamespace></PropertyGroup>",
    "<Choose><Otherwise><PropertyGroup><RootNamespace>A</RootNamespace></PropertyGroup></Otherwise></Choose>",
  ])("take a conditional root namespace when the project sets no other: %s", (rest) => {
    expect(csprojRootNamespace(project("", rest), "Web.csproj")).toBe("A");
  });

  it("read a .NET Framework project, with its byte order mark and XML namespace", () => {
    const text = `\ufeff<?xml version="1.0" encoding="utf-8"?>\r\n<Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003">\r\n  <PropertyGroup>\r\n    <RootNamespace>Acme.Shop</RootNamespace>\r\n  </PropertyGroup>\r\n</Project>`;
    expect(csprojRootNamespace(text, "Web.csproj")).toBe("Acme.Shop");
  });

  it("fall back to the project's name when the root namespace can't be evaluated", () => {
    // Set in Directory.Build.props, or by a property function other than Replace.
    for (const value of ["$(CompanyPrefix)Core", "$(MSBuildProjectName.ToLower())", "$(MSBuildProjectName"])
      expect(csprojRootNamespace(project(`<RootNamespace>${value}</RootNamespace>`), "Acme.Core.csproj")).toBe(
        "Acme.Core",
      );
    const replace = '<RootNamespace>$(MSBuildProjectName.Replace("$(Company).", ""))</RootNamespace>';
    expect(csprojRootNamespace(project(`<Company>Acme</Company>${replace}`), "Acme.Core.csproj")).toBe("Acme.Core");
    const prefix = "<Prefix>$(CompanyPrefix)</Prefix><RootNamespace>$(Prefix).Core</RootNamespace>";
    expect(csprojRootNamespace(project(prefix), "Acme.Core.csproj")).toBe("Acme.Core");
  });

  it("escape C# keywords", () => {
    expect(inferCsharpNamespace("/event/Class/record", "Acme")).toBe("Acme.@event.Class.record");
    expect(csprojRootNamespace("", "Acme.internal.csproj")).toBe("Acme.@internal");
  });

  it("are file-scoped from C# 10 and blocks before it (.NET Framework and Unity projects)", () => {
    const sdk = (tf: string) => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>${tf}</PropertyGroup></Project>`;
    expect(csprojFileScoped(sdk("<TargetFramework>net8.0</TargetFramework>"))).toBe(true);
    expect(csprojFileScoped(sdk("<TargetFrameworks>net6.0;net8.0</TargetFrameworks>"))).toBe(true);
    expect(csprojFileScoped(sdk("<TargetFrameworks>netstandard2.0;net8.0</TargetFrameworks>"))).toBe(false);
    expect(csprojFileScoped(sdk("<TargetFramework>net48</TargetFramework>"))).toBe(false);
    expect(csprojFileScoped(sdk("<TargetFramework>net5.0</TargetFramework>"))).toBe(false);
    expect(
      csprojFileScoped(sdk("<TargetFramework>netstandard2.1</TargetFramework><LangVersion>latest</LangVersion>")),
    ).toBe(true);
    expect(
      csprojFileScoped("<TargetFrameworkVersion>v4.7.1</TargetFrameworkVersion><LangVersion>9.0</LangVersion>"),
    ).toBe(false);
    expect(
      csprojFileScoped(sdk("<!-- <LangVersion>9.0</LangVersion> --><TargetFramework>net8.0</TargetFramework>")),
    ).toBe(true);
  });

  it("render C# classes with a file-scoped namespace, a block, or none", () => {
    const cls = tpl("csharp").kinds[0]!.body;
    const vars = { name: "OrderService", fileName: "OrderService.cs", packageName: "Acme.Shop" };
    expect(renderFileTemplate(cls, vars).text).toBe("namespace Acme.Shop;\n\npublic class OrderService\n{\n    \n}\n");
    expect(renderFileTemplate(blockScopedNamespace(cls), vars).text).toBe(
      "namespace Acme.Shop\n{\n    public class OrderService\n    {\n        \n    }\n}\n",
    );
    expect(renderFileTemplate(cls, { name: "Foo", fileName: "Foo.cs" }).text).toBe("public class Foo\n{\n    \n}\n");
    expect(tpl("csharp").kinds.map((k) => k.label)).toEqual(["Class", "Interface", "Struct", "Enum", "Record"]);
  });
});

describe("rendering", () => {
  it("renders a Java Exception kind extending Exception with the project-tree icon", () => {
    const java = tpl("java");
    expect(java.kinds.map((k) => k.id)).toContain("exception");
    const exception = java.kinds.find((k) => k.id === "exception")!;
    expect(exception.icon).toBe("exception");
    expect(
      renderFileTemplate(exception.body, { name: "Exception", fileName: "Exception.java", packageName: "" }).text,
    ).toContain("public class Exception extends java.lang.Exception");
    const r = renderFileTemplate(exception.body, {
      name: "BoomException",
      fileName: "BoomException.java",
      packageName: "com.acme",
    });
    expect(r.text).toBe("package com.acme;\n\npublic class BoomException extends java.lang.Exception {\n    \n}\n");
  });

  it("gives each Java kind the matching project-tree code icon", () => {
    const icons = Object.fromEntries(tpl("java").kinds.map((k) => [k.id, k.icon]));
    expect(icons).toMatchObject({
      class: "class",
      interface: "interface",
      enum: "enum",
      record: "record",
      annotation: "annotation",
      exception: "exception",
      test: "jvm-test",
    });
  });

  it("substitutes variables and places the caret", () => {
    const kind = tpl("java").kinds[0]!;
    const r = renderFileTemplate(kind.body, { name: "Foo", fileName: "Foo.java", packageName: "com.acme" });
    expect(r.text).toBe("package com.acme;\n\npublic class Foo {\n    \n}\n");
    expect(r.text.slice(r.caret)).toBe("\n}\n");
  });

  it("drops the package line when there is no package", () => {
    const kind = tpl("kotlin").kinds[0]!;
    const r = renderFileTemplate(kind.body, { name: "Foo", fileName: "Foo.kt" });
    expect(r.text).toBe("class Foo {\n    \n}\n");
  });

  it("caret defaults to the end and $$ is a dollar", () => {
    const r = renderFileTemplate("a$$b $YEAR$", { name: "", fileName: "", now: new Date(2030, 1, 1) });
    expect(r).toEqual({ text: "a$b 2030", caret: 8 });
  });

  it("knows the parts of the date, in both spellings", () => {
    const now = new Date(2030, 1, 3, 4, 5, 6);
    const body = "${YEAR}-${MONTH}-${DAY} ${HOUR}:${MINUTE}:$SECOND$ $MONTH_NAME_FULL$ ${DAY_NAME_SHORT}";
    const name = (options: Intl.DateTimeFormatOptions) => now.toLocaleDateString(undefined, options);
    expect(renderFileTemplate(body, { name: "", fileName: "", now }).text).toBe(
      `2030-02-03 04:05:06 ${name({ month: "long" })} ${name({ weekday: "short" })}`,
    );
  });
});

describe("includes", () => {
  const resolve = fragmentResolver([
    { name: "File Header", body: "/**\n * @author $USER$\n */\n" },
    { name: "Empty", body: "" },
    { name: "Method", body: "@Test\nvoid test() {\n    $END$\n}\n" },
  ]);

  it("expands #parse lines with the directive's indent and drops empty ones", () => {
    expect(expandIncludes('#parse("File Header")\nclass A {\n    #parse("Method")\n}', resolve)).toBe(
      "/**\n * @author $USER$\n */\nclass A {\n    @Test\n    void test() {\n        $END$\n    }\n}",
    );
    expect(expandIncludes('a\n#parse("Empty")\nb', resolve)).toBe("a\nb");
    expect(expandIncludes('#parse("Missing")', resolve)).toBe('#parse("Missing")');
  });

  it("resolves IDEA names with an extension", () => {
    expect(expandIncludes('#parse("File Header.java")', resolve)).toBe("/**\n * @author $USER$\n */");
  });

  it("renders includes with the template variables and ${VAR} syntax", () => {
    const r = renderFileTemplate(
      '#parse("File Header")\nclass ${NAME} {}',
      { name: "Foo", fileName: "Foo.java", user: "ann" },
      resolve,
    );
    expect(r.text).toBe("/**\n * @author ann\n */\nclass Foo {}");
  });

  it("builds the built-in test templates from code templates", () => {
    const r = renderFileTemplate(tpl("java").kinds.find((k) => k.id === "test")!.body, {
      name: "FooTest",
      fileName: "FooTest.java",
    });
    expect(r.text).toContain("class FooTest {\n\n    @Test\n    void test() {\n        \n    }\n}\n");
    expect(r.text.startsWith("import org.junit")).toBe(true);
  });
});

describe("reformat according to style", () => {
  it("is on unless the user turned it off", () => {
    expect(reformatsOnCreate({})).toBe(true);
    expect(reformatsOnCreate({ reformat: true })).toBe(true);
    expect(reformatsOnCreate({ reformat: false })).toBe(false);
  });

  const at = (text: string) => ({ text: text.replace("|", ""), caret: text.indexOf("|") });
  const moved = (before: string, after: string) => {
    const b = at(before);
    const a = at(after);
    return [caretAfterReformat(b.text, b.caret, a.text), a.caret];
  };

  it("keeps the caret inside the re-indented body", () => {
    const [got, want] = moved("class Foo {\n  |\n}\n", "class Foo {\n    |\n}\n");
    expect(got).toBe(want);
  });
  it("follows the tokens when whitespace around them changes", () => {
    const [got, want] = moved("fn main(){let x=1;|}", "fn main() {\n    let x = 1;|\n}");
    expect(got).toBe(want);
  });
  it("keeps spaces typed after a token on its line", () => {
    const [got, want] = moved("return |;", "return |;");
    expect(got).toBe(want);
  });
  it("stays at the start of the text and clamps past the end", () => {
    expect(caretAfterReformat("  a", 0, "a")).toBe(0);
    expect(caretAfterReformat("a b|".replace("|", ""), 3, "a")).toBe(1);
  });
});

describe("plugin template names and values", () => {
  it.each([".dockerignore", ".gitattributes", "Dockerfile", "Order.java"])("keeps exact filename %s", (fileName) => {
    expect(planFile({ ...tpl("java"), fileName }, "/p", "ignored")?.path).toBe(`/p/${fileName}`);
  });
  it.each([
    "",
    ".",
    "..",
    "../escape",
    "a/b",
    "a\\b",
    "/absolute",
    "C:evil",
    "a?",
    " a",
    "a.",
    "NUL.txt",
    "com1",
    "a\n",
  ])("rejects unsafe filename %j", (fileName) => {
    expect(planFile({ ...tpl("file"), fileName }, "/p", "")).toBeNull();
  });
  it("inserts variables literally and preserves UTF-16 caret offsets", () => {
    expect(
      renderFileTemplate("$ENTITY$ ${ENTITY} $NAME$ $END$x", {
        name: "Repo",
        fileName: "Repo.java",
        variables: { ENTITY: "😀$NAME$", NAME: "bad" },
      }),
    ).toEqual({ text: "😀$NAME$ 😀$NAME$ Repo x", caret: "😀$NAME$ 😀$NAME$ Repo ".length });
  });
});
