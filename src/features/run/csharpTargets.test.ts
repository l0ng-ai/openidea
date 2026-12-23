import { describe, expect, it } from "vitest";
import { csharpTargets } from "./csharpTargets";
import { targetConfig } from "./targets";
import { produceContext, produceFile, OPTIMISTIC } from "./producers";
import { dotnetTestType } from "./dotnetTypes";
import type { RunConfig } from "@/platform/ipc";

const config = (project: string): RunConfig => ({
  id: project,
  name: project,
  command: "dotnet",
  args: ["test", project],
  kind: "dotnet-test",
  params: { project, framework: "net9.0" },
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
});
const source = `namespace Demo.Tests;
public class Calculator {
 // [Fact] public void NotATest() {}
 [Xunit.Fact]
 public void Adds() { var s = "}"; }
 [Theory, InlineData(1)]
 public async Task Values(int n) { }
 public class Nested {
   [TestMethod] public void Child() {}
 }
}`;
describe("C# editor test targets", () => {
  it("tracks lines across multiline tokens and separate test classes", () => {
    const text = `namespace Demo {
/* a comment
   across lines */
class First {
  [Fact]
  void One(
  ) {}
}
class Second {
  [TestCase(
    1)]
  void Two(int value) {}
}
}`;
    expect(csharpTargets(text).map((t) => [t.line, t.path])).toEqual([
      [3, ["Demo.First"]],
      [5, ["Demo.First", "One"]],
      [8, ["Demo.Second"]],
      [11, ["Demo.Second", "Two"]],
    ]);
  });
  it("runs only methods declared in the chosen file", () => {
    const result = produceFile(
      { path: "/repo/two/Tests.cs", root: "/repo", content: source, configs: [config("/repo/two/Two.csproj")] },
      OPTIMISTIC,
    );
    expect(JSON.parse(result!.config!.params!.testMethods!)).toEqual([
      "Demo.Tests.Calculator.Adds",
      "Demo.Tests.Calculator.Values",
      "Demo.Tests.Calculator+Nested.Child",
    ]);
  });
  it("finds qualified and multiline attributes, nested types, and skips literals/comments", () => {
    expect(
      csharpTargets(source)
        .filter((t) => t.kind === "test")
        .map((t) => [t.line, t.path]),
    ).toEqual([
      [4, ["Demo.Tests.Calculator", "Adds"]],
      [6, ["Demo.Tests.Calculator", "Values"]],
      [8, ["Demo.Tests.Calculator+Nested", "Child"]],
    ]);
    expect(csharpTargets("namespace A { namespace B { class C { [Test] void T() {} } } }").at(-1)?.path).toEqual([
      "A.B.C",
      "T",
    ]);
  });
  it("keeps a test whose attributes or parameters hold an array initializer", () => {
    const text = `class Sums {
  [Theory]
  [InlineData(new[] { 1, 2 }, 3)]
  [InlineData(new int[] { 4, 5 },
    9)]
  public void Adds(int[] values, int sum) { var all = new[] { 1, 2 }; }
  [TestCase(new[] { typeof(int[]) }, TestName = "types")]
  public void Types(Type[] types) {}
  [Test]
  public void Lengths([Values(new[] { 1 }, new Demo.Color[2] { Color.Red, Color.Blue })] object values) {}
  public void Helper(int[] values) {}
}
class After {
  [Fact] public void Runs() {}
}`;
    expect(csharpTargets(text).map((t) => [t.line, t.path])).toEqual([
      [0, ["Sums"]],
      [5, ["Sums", "Adds"]],
      [7, ["Sums", "Types"]],
      [9, ["Sums", "Lengths"]],
      [12, ["After"]],
      [13, ["After", "Runs"]],
    ]);
  });
  it("finds generic test methods, constrained or not", () => {
    const text = `class Generic {
  [Theory, InlineData(1)]
  public void One<T>(T value) {}
  [Theory, InlineData(1, "a")]
  public void Two<TKey, TValue>(TKey key, TValue value)
    where TKey : struct
    where TValue : class, IComparable<TValue>
  {}
  [Fact]
  public Task<List<int>> Three<T>() where T : new() => Load<T>();
  public void Helper<T>(T value) where T : class { Call<T>(value); }
}`;
    expect(csharpTargets(text).map((t) => [t.line, t.path])).toEqual([
      [0, ["Generic"]],
      [2, ["Generic", "One"]],
      [4, ["Generic", "Two"]],
      [9, ["Generic", "Three"]],
    ]);
  });
  it.each([
    ["a verbatim interpolated string ending in a backslash", 'var s = @$"C:\\{Dir}\\";'],
    ["an interpolated verbatim string ending in a backslash", 'var s = $@"C:\\{Dir}\\";'],
    ["a verbatim string that starts and ends with quotes", 'var s = @"""a { b""";'],
    ["a raw string ending in a backslash", 'var s = """C:\\""";'],
    ["a raw string with a quote and a brace", 'var s = """5" {""";'],
    ["a raw string that ends with a quote", 'var s = """"{ """a" """";'],
    ["a raw string of several lines", 'var s = """\n      5" { it\'s\n      """;'],
    ["a raw string with quotes in an interpolation", 'var s = $"""\n  "a" {(b ? $@" ""{c}""" : "")}\n  """;'],
    [
      "a raw string in an interpolation",
      'Equal($"{{{Parse("""a""")}}}", """b"""); Equal($"{Trim("""a""")}", @"""a""", $"");',
    ],
    ["a region named with an apostrophe", "\n#region Bob's {\n#endregion\n"],
    ["quotes and braces in character literals", "var s = new string('\"', 1) + '\\'' + '{';"],
  ])("finds the test after %s", (_, body) => {
    const text = `class Paths {
  [Fact] public void First() { ${body} }
  [Fact] public void Second() { Log("it's }"); }
}
class After {
  [Fact] public void Third() {}
}`;
    const added = body.split("\n").length - 1;
    expect(csharpTargets(text).map((t) => [t.line, t.path])).toEqual([
      [0, ["Paths"]],
      [1, ["Paths", "First"]],
      [2 + added, ["Paths", "Second"]],
      [4 + added, ["After"]],
      [5 + added, ["After", "Third"]],
    ]);
  });
  it("finds no tests in the text of a string", () => {
    const text = `class Generator {
  const string Raw = """
    class A { [Fact] public void InRaw() {} }
    """;
  const string Verbatim = @$"C:\\"; const string Code = "class B { [Fact] public void InString() {} }";
  [Fact] public void Real() {}
}`;
    expect(csharpTargets(text).map((t) => t.path)).toEqual([["Generator"], ["Generator", "Real"]]);
  });
  it("selects the owning project when same-named tests exist in sibling projects", () => {
    const targets = csharpTargets(source);
    const configs = [config("one/One.csproj"), config("two/Two.csproj")];
    const result = targetConfig(
      targets.find((t) => t.name === "Adds")!,
      "two/Tests.cs",
      configs,
      source,
    )!;
    expect(result.params?.project).toBe("two/Two.csproj");
    expect(dotnetTestType.commandLine(result.params!)?.args).toContain("FullyQualifiedName=Demo.Tests.Calculator.Adds");
  });
  it("normalizes absolute workspace project paths for caret/gutter launch", () => {
    const result = produceContext(
      {
        path: "/repo/two/Tests.cs",
        root: "/repo",
        content: source,
        line: 4,
        configs: [config("/repo/one/One.csproj"), config("/repo/two/Two.csproj")],
      },
      OPTIMISTIC,
    );
    expect(result?.config?.params?.project).toBe("two/Two.csproj");
  });
});
