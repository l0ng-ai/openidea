import { ChangeSet, Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import type { Location, References } from "@/bindings";
import {
  applyProfile,
  BUILTIN_INSPECTIONS,
  CSHARP_UNUSED_TYPES_INSPECTION,
  CSHARP_UNUSED_TYPES_PRODUCER,
} from "@/platform/inspections";
import type { OutlineItem, SymbolKind } from "@/platform/ipc";
import {
  PathViews,
  attributeNames,
  baseTypes,
  buildOutput,
  codeMention,
  scanAll,
  isApplicationProject,
  outside,
  referencesVerdict,
  stringMention,
  touched,
  typeDeclarations,
  unusedDiagnostic,
  usedImplicitly,
} from "./unusedTypes";

const SOURCE = `namespace App;

[UsedImplicitly]
sealed class Marked { }

[JetBrains.Annotations.PublicAPI]
public sealed class ForOtherSolutions { }

public class Outer
{
    public sealed class Inner { }
}

public sealed class CouponIssueActionService : ICouponIssueActionService
{
    public string Label => nameof(CouponIssueActionService);
}

[ApiController]
class Orders : ControllerBase { }

class UsersController { }

partial class Split { }

static class Extensions { }

class Notifications : Hub { }

class Worker : BackgroundService { }

class OrderTests
{
    [Fact]
    public void Works() { }
}

class WindowTests
{
    [WpfFact]
    public void Opens() { }
}

enum Color { Red }

internal class MappingProfile : Profile { }

class CreateOrderHandler : IRequestHandler<CreateOrder, int> { }

class OrderCreatedHandler : INotificationHandler<OrderCreated> { }

class LoggingBehavior<TRequest, TResponse> : IPipelineBehavior<TRequest, TResponse> { }

class OrderValidator : AbstractValidator<Order> { }

class OrderConfiguration : IEntityTypeConfiguration<Order> { }

class ShopContext : IdentityDbContext<User> { }

class Initial : Migration { }

class CleanupJob : IJob { }

class MoneyConverter : JsonConverter<Money> { }

class Counter : ComponentBase { }

class EmailTagHelper : TagHelper { }

class CartViewComponent : ViewComponent { }

class IndexModel : PageModel { }

class TimingMiddleware : IMiddleware { }

class AuditAttribute : Attribute { }

class RequestTiming
{
    public async Task InvokeAsync(HttpContext context) { }
}

class Plain : IDisposable
{
    public void Invoke(string name) { }
}

[Serializable]
class Snapshot { }

[DataContract, UsedImplicitly]
class Combined { }

/// <summary>Found by name.</summary>
[DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.All)]
class Plugin { }

[Obsolete("Use Color"), DebuggerDisplay("{Name}")]
class Legacy { }

class Player : MonoBehaviour { }

class GameSettings : ScriptableObject { }

class QualifiedTests
{
    [Xunit.Fact]
    public void Works() { }
}

class TraitTests
{
    [Trait("Category", "Slow"), Fact]
    public void Works() { }
}

class Payload
{
    [JsonPropertyName("id")]
    public int Id { get; set; }
}

class Indexed
{
    public int First(int[] values) => values[0];
    public Item[] All(Item catFact) =>
        [catFact];
}

internal class Hidden
{
    public class Nested { }
}

public class Shown
{
    private protected class Guarded { }
}
`;

const text = Text.of(SOURCE.split("\n"));

const pos = (offset: number) => {
  const line = text.lineAt(offset);
  return { line: line.number - 1, col: offset - line.from };
};

/** An outline item over the declaration that starts at `header` and names `name`. */
function item(header: string, name: string, kind: SymbolKind, children: OutlineItem[] = []): OutlineItem {
  const from = SOURCE.indexOf(header);
  if (from < 0) throw new Error(`no ${header}`);
  const open = SOURCE.indexOf("{", from);
  let depth = 0;
  let to = open;
  for (; to < SOURCE.length; to++) {
    if (SOURCE[to] === "{") depth++;
    else if (SOURCE[to] === "}" && --depth === 0) break;
  }
  const at = SOURCE.indexOf(name, from);
  return {
    name,
    detail: null,
    kind,
    range: { start: pos(from), end: pos(to + 1) },
    selection_range: { start: pos(at), end: pos(at + name.length) },
    children,
  };
}

const classes = [
  ["[UsedImplicitly]", "Marked"],
  ["[JetBrains.Annotations.PublicAPI]", "ForOtherSolutions"],
  ["public sealed class CouponIssueActionService", "CouponIssueActionService"],
  ["[ApiController]", "Orders"],
  ["class UsersController", "UsersController"],
  ["partial class Split", "Split"],
  ["static class Extensions", "Extensions"],
  ["class Notifications", "Notifications"],
  ["class Worker", "Worker"],
  ["class OrderTests", "OrderTests"],
  ["class WindowTests", "WindowTests"],
  ["internal class MappingProfile", "MappingProfile"],
  ["class CreateOrderHandler", "CreateOrderHandler"],
  ["class OrderCreatedHandler", "OrderCreatedHandler"],
  ["class LoggingBehavior", "LoggingBehavior"],
  ["class OrderValidator", "OrderValidator"],
  ["class OrderConfiguration", "OrderConfiguration"],
  ["class ShopContext", "ShopContext"],
  ["class Initial", "Initial"],
  ["class CleanupJob", "CleanupJob"],
  ["class MoneyConverter", "MoneyConverter"],
  ["class Counter", "Counter"],
  ["class EmailTagHelper", "EmailTagHelper"],
  ["class CartViewComponent", "CartViewComponent"],
  ["class IndexModel", "IndexModel"],
  ["class TimingMiddleware", "TimingMiddleware"],
  ["class AuditAttribute", "AuditAttribute"],
  ["class RequestTiming", "RequestTiming"],
  ["class Plain", "Plain"],
  ["[Serializable]", "Snapshot"],
  ["[DataContract, UsedImplicitly]", "Combined"],
  ["/// <summary>Found by name.", "Plugin"],
  ['[Obsolete("Use Color")', "Legacy"],
  ["class Player", "Player"],
  ["class GameSettings", "GameSettings"],
  ["class QualifiedTests", "QualifiedTests"],
  ["class TraitTests", "TraitTests"],
  ["class Payload", "Payload"],
  ["class Indexed", "Indexed"],
] as const;

const declarations = typeDeclarations(
  [
    ...classes.map(([header, name]) => item(header, name, "class")),
    item("public class Outer", "Outer", "class", [item("public sealed class Inner", "Inner", "class")]),
    item("enum Color", "Color", "enum"),
    item("internal class Hidden", "Hidden", "class", [item("public class Nested", "Nested", "class")]),
    item("public class Shown", "Shown", "class", [item("private protected class Guarded", "Guarded", "class")]),
  ],
  text,
);
const declaration = (name: string) => declarations.find((d) => d.name === name)!;

function location(path: string, line: number): Location {
  return { path, uri: null, range: { start: { line, col: 0 }, end: { line, col: 1 } } };
}

function references(locations: Location[], incomplete: References["incomplete"] = null): References {
  return { locations, incomplete };
}

describe("unused C# types", () => {
  const checked = (library: boolean) =>
    declarations.filter((d) => !usedImplicitly(d, text, library)).map((d) => d.name);

  it("checks an ordinary type, and the types a framework or the author marks as used are left alone", () => {
    expect(checked(false)).toEqual([
      "CouponIssueActionService",
      "Plain",
      "Legacy",
      "Indexed",
      "Outer",
      "Inner",
      "Color",
      "Hidden",
      "Nested",
      "Shown",
      "Guarded",
    ]);
  });

  it("leaves alone the public and protected types of a class library, which code outside may use", () => {
    expect(checked(true)).toEqual(["Plain", "Legacy", "Indexed", "Color", "Hidden", "Nested", "Guarded"]);
    expect(declaration("Inner").exported).toBe(true);
    expect(declaration("Nested").exported).toBe(false);
    expect(declaration("Guarded").exported).toBe(false);
  });

  it("depends on the project only through exported types, so the rest is worked out once per text", () => {
    for (const d of declarations)
      expect(usedImplicitly(d, text, true), d.name).toBe(d.exported || usedImplicitly(d, text, false));
  });

  it("leaves alone types found by assembly scanning and DI conventions", () => {
    for (const name of [
      "MappingProfile",
      "CreateOrderHandler",
      "OrderCreatedHandler",
      "LoggingBehavior",
      "OrderValidator",
      "OrderConfiguration",
      "ShopContext",
      "Initial",
      "CleanupJob",
      "MoneyConverter",
      "Counter",
      "EmailTagHelper",
      "CartViewComponent",
      "IndexModel",
      "TimingMiddleware",
      "AuditAttribute",
      "Player",
      "GameSettings",
    ])
      expect(usedImplicitly(declaration(name), text, false), name).toBe(true);
  });

  it("leaves alone types with serialization, reflection or any attribute that is not just descriptive", () => {
    for (const name of ["Marked", "ForOtherSolutions", "Orders", "Snapshot", "Combined", "Plugin"])
      expect(usedImplicitly(declaration(name), text, false), name).toBe(true);
    expect(usedImplicitly(declaration("Legacy"), text, false)).toBe(false);
  });

  it("leaves alone test classes and serialized types, whatever form their member attributes take", () => {
    for (const name of ["OrderTests", "WindowTests", "QualifiedTests", "TraitTests", "Payload"])
      expect(usedImplicitly(declaration(name), text, false), name).toBe(true);
    // An indexer is no attribute.
    expect(usedImplicitly(declaration("Indexed"), text, false)).toBe(false);
  });

  it("reads attribute names in lists, with namespaces, targets, arguments and the Attribute suffix", () => {
    expect(attributeNames("[Serializable, Xunit.Fact]")).toEqual(["Serializable", "Fact"]);
    expect(
      attributeNames("[type: global::JetBrains.Annotations.UsedImplicitlyAttribute(ImplicitUseKindFlags.Access)]"),
    ).toEqual(["UsedImplicitly"]);
    expect(attributeNames('[Trait("a, b", "c"), InlineData(new[] { 1, 2 })]')).toEqual(["Trait", "InlineData"]);
    expect(attributeNames("[Attribute]")).toEqual(["Attribute"]);
  });

  it("tells applications and test projects from libraries", () => {
    expect(isApplicationProject("<Project><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>")).toBe(
      true,
    );
    expect(isApplicationProject('<Project Sdk="Microsoft.NET.Sdk.Web"></Project>')).toBe(true);
    expect(
      isApplicationProject(
        '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0.0" /></ItemGroup>',
      ),
    ).toBe(true);
    expect(isApplicationProject('<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup /></Project>')).toBe(false);
    expect(isApplicationProject('<Project Sdk="Microsoft.NET.Sdk.Razor"></Project>')).toBe(false);
  });

  it("finds a type named in a C# string literal, not in its own declaration", () => {
    const mention = new RegExp(stringMention("Plugin"));
    expect(mention.test('var type = Type.GetType("App.Plugins.Plugin, App");')).toBe(true);
    expect(mention.test('Activator.CreateInstance("App", "Plugin")')).toBe(true);
    expect(mention.test("class Plugin { }")).toBe(false);
    expect(mention.test('var p = "PluginHost";')).toBe(false);
  });

  it("treats a class with InvokeAsync(HttpContext) as conventional middleware, not any Invoke", () => {
    expect(usedImplicitly(declaration("RequestTiming"), text, false)).toBe(true);
    expect(usedImplicitly(declaration("Plain"), text, false)).toBe(false);
  });

  it("reads the attributes, modifiers and base list up to the body", () => {
    expect(declaration("Marked").attributes).toEqual(["UsedImplicitly"]);
    expect(declaration("Marked").modifiers).toMatch(/^sealed class\s*$/);
    expect(declaration("CouponIssueActionService").tail).toContain(": ICouponIssueActionService");
    const t = declaration("CouponIssueActionService");
    expect(text.sliceString(t.bodyFrom, t.to)).toContain("nameof(CouponIssueActionService)");
  });

  it("does not count references inside the type itself", () => {
    const t = declaration("CouponIssueActionService");
    const isOutside = outside("/p/A.cs", t);
    expect(isOutside(location("/p/A.cs", t.range.start.line + 2))).toBe(false);
    expect(isOutside(location("/p/A.cs", t.range.end.line + 3))).toBe(true);
    expect(isOutside(location("/p/B.cs", t.range.start.line + 2))).toBe(true);
  });

  it("says nothing when the references search is incomplete", () => {
    const t = declaration("CouponIssueActionService");
    expect(referencesVerdict(references([], "indexing"), "/p/A.cs", t)).toBe("unknown");
    expect(referencesVerdict(references([], "tooManyFiles"), "/p/A.cs", t)).toBe("unknown");
    expect(referencesVerdict(references([location("/p/A.cs", t.range.start.line + 2)]), "/p/A.cs", t)).toBe("unused");
    expect(referencesVerdict(references([location("/p/B.cs", 3)]), "/p/A.cs", t)).toBe("used");
    expect(unusedDiagnostic(t)).toMatchObject({ severity: "info", unnecessary: true });
  });

  it("is an inspection the profile can turn off", () => {
    expect(BUILTIN_INSPECTIONS.find((b) => b.id === CSHARP_UNUSED_TYPES_INSPECTION)).toMatchObject({
      producer: CSHARP_UNUSED_TYPES_PRODUCER,
      group: "C#",
    });
    const items = [unusedDiagnostic(declaration("CouponIssueActionService"))];
    expect(applyProfile({}, CSHARP_UNUSED_TYPES_PRODUCER, items)).toEqual(items);
    const off = { [CSHARP_UNUSED_TYPES_INSPECTION]: { enabled: false } };
    expect(applyProfile(off, CSHARP_UNUSED_TYPES_PRODUCER, items)).toEqual([]);
  });
});

describe("incremental checks", () => {
  const before = Text.of(["class A", "{", "    // a note", "    Order order;", "}"]);
  const change = (from: number, to: number, insert: string) => {
    const changes = ChangeSet.of([{ from, to, insert }], before.length);
    return touched(before, changes.apply(before), changes);
  };
  const at = (s: string) => before.toString().indexOf(s);

  it("an edit in a comment touches only the words on its line, which name no type", () => {
    const t = change(at("note"), at("note") + 4, "remark");
    expect([...t.names].sort()).toEqual(["a", "note", "remark"]);
    expect(t.farReaching).toBe(false);
  });

  it("an edit next to a usage touches its name, before and after", () => {
    expect(change(at("Order"), at("Order") + 5, "Invoice").names).toEqual(new Set(["Order", "order", "Invoice"]));
    // Finishing an identifier: the inserted letter alone names nothing.
    const t = change(at("Order") + 5, at("Order") + 5, "s");
    expect(t.names.has("Orders")).toBe(true);
    expect(t.names.has("Order")).toBe(true);
  });

  it("a block comment, a using or a directive can reveal usages on other lines", () => {
    expect(change(at("    // a"), at("    // a"), "/*").farReaching).toBe(true);
    expect(change(0, 0, "using App.Orders;\n").farReaching).toBe(true);
    expect(change(0, 0, "#if DEBUG\n").farReaching).toBe(true);
    expect(change(at("note"), at("note"), "x").farReaching).toBe(false);
  });
});

describe("diagnostics lifetime", () => {
  it("keeps a file's diagnostics while another split still shows it", () => {
    const views = new PathViews<string>();
    views.add("/p/A.cs", "left");
    views.add("/p/A.cs", "right");
    expect(views.remove("/p/A.cs", "left")).toBe(false);
    expect([...views.of("/p/A.cs")]).toEqual(["right"]);
    expect(views.remove("/p/A.cs", "right")).toBe(true);
    expect(views.paths()).toEqual([]);
  });

  it("releases the old path of a renamed file", () => {
    const views = new PathViews<string>();
    views.add("/p/Old.cs", "only");
    expect(views.remove("/p/Old.cs", "only")).toBe(true);
    views.add("/p/New.cs", "only");
    expect(views.paths()).toEqual(["/p/New.cs"]);
    // Removing an editor twice, or one never added, clears nothing.
    expect(views.remove("/p/Old.cs", "only")).toBe(false);
    expect(views.remove("/p/New.cs", "other")).toBe(false);
  });
});

describe("declarations as the language server reports them", () => {
  const src = String.raw`[Description("a [b] c")] internal class Described { }
class Repo<T> where T : class { }
class A { } class B { A a; }`;
  const doc = Text.of(src.split("\n"));
  const p = (offset: number) => {
    const line = doc.lineAt(offset);
    return { line: line.number - 1, col: offset - line.from };
  };
  /** Roslyn's outline item: the range starts at the attributes, the name may carry type parameters. */
  const outlined = (name: string, header: string, identifier: string): OutlineItem => {
    const from = src.indexOf(header);
    const at = src.indexOf(identifier, from);
    return {
      name,
      detail: null,
      kind: "class",
      range: { start: p(from), end: p(src.indexOf("}", from) + 1) },
      selection_range: { start: p(at), end: p(at + identifier.length) },
      children: [],
    };
  };
  const [described, repo, a] = typeDeclarations(
    [
      outlined("Described", "[Description", "Described"),
      outlined("Repo<T>", "class Repo", "Repo"),
      outlined("A", "class A", "A"),
      outlined("B", "class B", "B"),
    ],
    doc,
  );
  const location = (path: string, offset: number): Location => ({
    path,
    uri: null,
    range: { start: p(offset), end: p(offset + 1) },
  });

  it("names a generic type by its identifier, as edits and text searches see it", () => {
    expect(repo!.name).toBe("Repo");
    expect(repo!.tail).toContain("where T : class");
  });

  it("reads the modifiers past attributes with brackets in their arguments", () => {
    expect(described!.attributes).toEqual(["Description"]);
    expect(described!.modifiers.trim()).toBe("internal class");
    expect(described!.exported).toBe(false);
    expect(usedImplicitly(described!, doc, false)).toBe(false);
  });

  it("tells a usage from the declaration on the same line, and compares Windows paths without case", () => {
    expect(outside("/p/A.cs", a!)(location("/p/A.cs", src.indexOf("A a;")))).toBe(true);
    expect(outside("/p/A.cs", a!)(location("/p/A.cs", src.indexOf("A {")))).toBe(false);
    expect(outside("C:\\p\\A.cs", a!)(location("c:/p/A.cs", src.indexOf("A {")))).toBe(false);
  });

  it("reads attribute lists past verbatim strings and comparisons", () => {
    expect(attributeNames(String.raw`[Description(@"C:\"), UsedImplicitly]`)).toEqual([
      "Description",
      "UsedImplicitly",
    ]);
    expect(attributeNames('[Description(@"say ""hi"""), UsedImplicitly]')).toEqual(["Description", "UsedImplicitly"]);
    expect(attributeNames("[DefaultValue(A > B), UsedImplicitly]")).toEqual(["DefaultValue", "UsedImplicitly"]);
  });

  it("reads project SDKs in single quotes", () => {
    expect(isApplicationProject("<Project Sdk='Microsoft.NET.Sdk.Worker'></Project>")).toBe(true);
  });
});

describe("declarations as csharp-ls reports them", () => {
  // csharp-ls 0.30: a type's range starts where the previous declaration ends, so blank lines,
  // comments and preprocessor directives before the attributes are part of it.
  const lines = [
    "namespace App;",
    "",
    "#region Models",
    "/// <summary>A [snapshot].</summary>",
    "[Serializable]",
    "internal class InRegion { }",
    "#endregion",
    "",
    "#pragma warning disable CS0169",
    "[DataContract]",
    "public class AfterPragma { }",
    "#pragma warning restore CS0169",
    "",
    "#nullable enable",
    "internal class Plain { }",
  ];
  const doc = Text.of(lines);
  const item = (name: string, from: number, to: number): OutlineItem => {
    const line = lines.findIndex((l) => l.includes(`class ${name} `));
    const col = lines[line]!.indexOf(name);
    return {
      name,
      detail: null,
      kind: "class",
      range: { start: { line: from, col: 0 }, end: { line: to, col: 0 } },
      selection_range: { start: { line, col }, end: { line, col: col + name.length } },
      children: [],
    };
  };
  const [inRegion, afterPragma, plain] = typeDeclarations(
    [item("InRegion", 1, 6), item("AfterPragma", 6, 11), item("Plain", 11, 14)],
    doc,
  );

  it("reads the attributes past directives and comments before them", () => {
    expect(inRegion!.attributes).toEqual(["Serializable"]);
    expect(afterPragma!.attributes).toEqual(["DataContract"]);
    expect(usedImplicitly(inRegion!, doc, false)).toBe(true);
    expect(usedImplicitly(afterPragma!, doc, false)).toBe(true);
  });

  it("reads the modifiers without the directives", () => {
    expect(afterPragma!.modifiers.trim()).toBe("public class");
    expect(afterPragma!.exported).toBe(true);
    expect(plain!.modifiers.trim()).toBe("internal class");
    expect(plain!.attributes).toEqual([]);
    expect(usedImplicitly(plain!, doc, false)).toBe(false);
  });
});

describe("far-reaching edits", () => {
  const farReaching = (line: string) => {
    const before = Text.of(["class A", "{", "}"]);
    const changes = ChangeSet.of([{ from: before.line(2).to, insert: `\n${line}` }], before.length);
    return touched(before, changes.apply(before), changes).farReaching;
  };

  it("a using directive resolves names of the whole file, a using statement does not", () => {
    expect(farReaching("using static System.Math;")).toBe(true);
    expect(farReaching("global using System.Linq;")).toBe(true);
    expect(farReaching("using Json = System.Text.Json;")).toBe(true);
    expect(farReaching("using Map = System.Collections.Generic.Dictionary<string, int>;")).toBe(true);
    expect(farReaching("    using var stream = Open();")).toBe(false);
    expect(farReaching("    using (var stream = Open())")).toBe(false);
    expect(farReaching("    using FileStream stream = Open();")).toBe(false);
  });

  it("a region is no directive that hides code, a verbatim interpolated string spans lines", () => {
    expect(farReaching("#region Fields")).toBe(false);
    expect(farReaching("#endregion")).toBe(false);
    expect(farReaching("#if DEBUG")).toBe(true);
    expect(farReaching('var s = @$"')).toBe(true);
  });
});

describe("build output", () => {
  it("is what a build or restore writes under bin/ and obj/, on any platform", () => {
    expect(buildOutput("/p/App/obj/Debug/net9.0/App.AssemblyInfo.cs")).toBe(true);
    expect(buildOutput("/p/App/obj/App.csproj.nuget.g.props")).toBe(true);
    expect(buildOutput("C:\\p\\App\\bin\\Debug\\appsettings.json")).toBe(true);
    expect(buildOutput("/p/App/Bin/App.dll.config")).toBe(true);
    expect(buildOutput("/p/App/Services/Binder.cs")).toBe(false);
    expect(buildOutput("/p/App/objects/Order.cs")).toBe(false);
    expect(buildOutput("/p/App/App.csproj")).toBe(false);
  });
});

describe("assembly scanning", () => {
  it("reads the bases past type parameters, a primary constructor and constraints", () => {
    expect(baseTypes(" : IPlugin, global::App.IDisposable ")).toEqual(["IPlugin", "IDisposable"]);
    expect(baseTypes("<T>(Dictionary<string, int> map) : Repo<T, int>, IRepo<T> where T : class, new() ")).toEqual([
      "Repo",
      "IRepo",
    ]);
    expect(baseTypes('([property: JsonPropertyName("id")] int Id) : Entity')).toEqual(["Entity"]);
    expect(baseTypes("<T> where T : IComparable<T> ")).toEqual([]);
    expect(baseTypes(" ")).toEqual([]);
  });

  it("finds a type through the base a scan filters by, on either side of the filter", () => {
    const found = (line: string) => new RegExp(codeMention("CsvExporter", ["IExporter", "ExporterBase"])).test(line);
    expect(found(".Where(t => typeof(IExporter).IsAssignableFrom(t))")).toBe(true);
    expect(found(".Where(t => t.IsSubclassOf(typeof(ExporterBase)))")).toBe(true);
    expect(found(".AddClasses(c => c.AssignableTo<IExporter>())")).toBe(true);
    expect(found(".Where(t => t.GetInterfaces().Contains(typeof(IExporter)))")).toBe(true);
    expect(found('Type.GetType("App.CsvExporter")')).toBe(true);
    expect(found("IExporter exporter = Create();")).toBe(false);
    expect(found(".Where(t => typeof(IImporter).IsAssignableFrom(t))")).toBe(false);
    expect(new RegExp(codeMention("Plain", [])).test(".Where(t => typeof(Plain).IsAssignableFrom(t))")).toBe(false);
  });

  it("knows registrations of every class of an assembly from filtered ones", () => {
    expect(
      scanAll.test("services.Scan(s => s.FromAssemblyOf<Program>().AddClasses().AsImplementedInterfaces());"),
    ).toBe(true);
    expect(scanAll.test("s.AddClasses(publicOnly: false)")).toBe(true);
    expect(scanAll.test("builder.RegisterAssemblyTypes(typeof(Program).Assembly);")).toBe(true);
    expect(scanAll.test(".AddClasses(c => c.AssignableTo<IService>())")).toBe(false);
  });

  it("an edit of a scanning line can make any type of its base used", () => {
    const before = Text.of(["class A", "{", "}"]);
    const changes = ChangeSet.of(
      [{ from: before.line(2).to, insert: "\n    var t = typeof(IPlugin).IsAssignableFrom(x);" }],
      before.length,
    );
    expect(touched(before, changes.apply(before), changes).farReaching).toBe(true);
  });
});
