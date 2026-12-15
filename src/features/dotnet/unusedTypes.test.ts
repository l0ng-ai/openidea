import { Text } from "@codemirror/state";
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
  candidates,
  outside,
  referencesVerdict,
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
] as const;

const declarations = typeDeclarations(
  [
    ...classes.map(([header, name]) => item(header, name, "class")),
    item("public class Outer", "Outer", "class", [item("public sealed class Inner", "Inner", "class")]),
    item("enum Color", "Color", "enum"),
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
  it("checks an ordinary type, and the types a framework or the author marks as used are left alone", () => {
    const checked = declarations.filter((d) => !usedImplicitly(d, text)).map((d) => d.name);
    expect(checked).toEqual(["CouponIssueActionService", "Plain", "Outer", "Inner", "Color"]);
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
    ])
      expect(usedImplicitly(declaration(name), text), name).toBe(true);
  });

  it("checks public and nested types, a class library's included, unless marked [PublicAPI]", () => {
    expect(candidates(declarations, text).map((d) => d.name)).toEqual([
      "CouponIssueActionService",
      "Plain",
      "Outer",
      "Inner",
      "Color",
    ]);
    expect(usedImplicitly(declaration("ForOtherSolutions"), text)).toBe(true);
  });

  it("treats a class with InvokeAsync(HttpContext) as conventional middleware, not any Invoke", () => {
    expect(usedImplicitly(declaration("RequestTiming"), text)).toBe(true);
    expect(usedImplicitly(declaration("Plain"), text)).toBe(false);
  });

  it("reads the header up to the body, attributes included", () => {
    expect(declaration("Marked").header).toContain("[UsedImplicitly]");
    expect(declaration("CouponIssueActionService").header).toContain(": ICouponIssueActionService");
    const t = declaration("CouponIssueActionService");
    expect(text.sliceString(t.bodyFrom, t.to)).toContain("nameof(CouponIssueActionService)");
  });

  it("does not count references inside the type itself", () => {
    const t = declaration("CouponIssueActionService");
    const isOutside = outside("/p/A.cs", t);
    expect(isOutside(location("/p/A.cs", t.startLine + 2))).toBe(false);
    expect(isOutside(location("/p/A.cs", t.endLine + 3))).toBe(true);
    expect(isOutside(location("/p/B.cs", t.startLine + 2))).toBe(true);
  });

  it("says nothing when the references search is incomplete", () => {
    const t = declaration("CouponIssueActionService");
    expect(referencesVerdict(references([], "indexing"), "/p/A.cs", t)).toBe("unknown");
    expect(referencesVerdict(references([], "tooManyFiles"), "/p/A.cs", t)).toBe("unknown");
    expect(referencesVerdict(references([location("/p/A.cs", t.startLine + 2)]), "/p/A.cs", t)).toBe("unused");
    expect(referencesVerdict(references([location("/p/B.cs", 3)]), "/p/A.cs", t)).toBe("used");
    expect(unusedDiagnostic(t)).toMatchObject({ severity: "warning", unnecessary: true });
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
