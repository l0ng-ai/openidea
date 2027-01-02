import { describe, expect, it } from "vitest";
import {
  solutionFolders,
  solutionPaths,
  jsonOutput,
  dotnetLaunchArgs,
  dotnetTestArgs,
  globalRunner,
  projectItems,
  type DotnetProject,
} from "./dotnet";
import { dotnetTestType } from "@/features/run/dotnetTypes";
import { DotnetReports } from "@/features/run/testing/dotnet";

const project: DotnetProject = {
  path: "C:/My Repo/Tests.csproj",
  name: "Tests",
  frameworks: ["net9.0"],
  configurations: ["Debug", "Release"],
  references: [],
  packages: [],
  test: true,
  runner: "vstest",
  adapter: "mstest",
  trx: true,
};
describe(".NET workspace formats and runners", () => {
  it("reads global.json comments and trailing commas without changing string values", () => {
    expect(
      globalRunner(
        '{ // comment\n "test": { "runner": "Microsoft.Testing.Platform", }, "unused": "https://example.com/,}", }',
      ),
    ).toBe("mtp");
    // A comment between a trailing comma and the bracket it stands before.
    for (const comment of ["// the new runner\n", "/* the new runner */"])
      expect(globalRunner(`{ "test": { "runner": "Microsoft.Testing.Platform", ${comment} }, ${comment} }`)).toBe(
        "mtp",
      );
  });
  it("keeps SDK options before the legacy MTP argument boundary", () => {
    const line = dotnetTestType.commandLine({
      project: project.path,
      runner: "mtp-legacy",
      programArgs: "--no-build --filter Name=One",
      testMethods: '["A.Tests.Two"]',
    })!;
    expect(line.args.indexOf("--no-build")).toBeLessThan(line.args.indexOf("--"));
    expect(line.args.slice(line.args.indexOf("--") + 1)).toEqual(["--filter", "FullyQualifiedName=A.Tests.Two"]);
  });
  it.each([
    ["vstest", ["--cov", "--", "A=1"]],
    ["mtp", ["--", "A=1", "--cov"]],
  ])("places %s coverage arguments", (runner, tail) => {
    const p = { project: project.path, runner, programArgs: "-- A=1", coverageArgs: '["--cov"]' };
    expect(dotnetTestType.commandLine(p)!.args.slice(-3)).toEqual(tail);
  });
  it("resolves solution projects, XML entities and external references", () => {
    expect(
      solutionPaths(
        'Project("id") = "Tests", "..\\outside\\Tests.csproj", "id"\nProject("id") = "Folder", "Folder", "id"',
        false,
        "C:/repo",
      ),
    ).toEqual(["C:/outside/Tests.csproj"]);
    expect(
      solutionPaths(
        '<Solution><Folder Name="src"><Project Path="A&amp;B/App.csproj" /></Folder></Solution>',
        true,
        "/repo",
      ),
    ).toEqual(["/repo/A&B/App.csproj"]);
  });
  it("lists every MSBuild project a solution names, not only C#, F# and VB ones (#9255)", () => {
    expect(
      solutionPaths(
        '<Solution><Project Path="client/client.esproj" /><Project Path="server/server.csproj" /></Solution>',
        true,
        "/repo",
      ),
    ).toEqual(["/repo/client/client.esproj", "/repo/server/server.csproj"]);
    expect(
      solutionPaths(
        'Project("id") = "Db", "Db\\Db.sqlproj", "id"\nProject("id") = "Native", "Native\\Native.vcxproj", "id"\nProject("id") = "Folder", "Folder", "id"',
        false,
        "/repo",
      ),
    ).toEqual(["/repo/Db/Db.sqlproj", "/repo/Native/Native.vcxproj"]);
    expect(
      solutionFolders(
        '<Solution><Folder Name="/web/"><Project Path="client/client.esproj" /></Folder></Solution>',
        true,
        "/repo",
      ),
    ).toEqual([{ path: ["web"], files: [], projects: ["/repo/client/client.esproj"] }]);
  });
  it("reads JSON despite SDK banners", () =>
    expect(jsonOutput('Welcome\n{"Properties":{"TargetFramework":"net9.0"}}\n')).toEqual({
      Properties: { TargetFramework: "net9.0" },
    }));
  it.each(["vstest", "mtp", "mtp-legacy"] as const)(
    "keeps %s discovery arguments in the correct command layer",
    (runner) => {
      const args = dotnetTestArgs({ ...project, runner }, "net9.0", ["--list-tests"], "Release");
      expect(args.includes("--project")).toBe(runner === "mtp");
      expect(args.includes("--")).toBe(runner === "mtp-legacy");
      expect(args.at(-1)).toBe("--list-tests");
    },
  );
  it.each(["mtp", "mtp-legacy"])("launches %s with TRX and adapter-native selectors", (runner) => {
    const p = {
      project: project.path,
      framework: "net9.0",
      runner,
      adapter: "xunit",
      testMethods: JSON.stringify(["A.Tests.One", "A.Tests.Two"]),
    };
    const line = dotnetTestType.commandLine(p)!;
    expect(line.args).toContain("--filter-method");
    expect(line.args).not.toContain("--filter");
    const reporting = new DotnetReports().launch({
      id: "test",
      name: "test",
      kind: "dotnet-test",
      ...line,
      params: p,
      cwd: null,
      env: {},
      isTest: true,
      detected: true,
      debugAdapter: null,
    });
    expect(reporting.args).toContain("--report-trx");
    expect(reporting.args).not.toContain("--logger");
  });
});

describe("a project's file items", () => {
  it("names what its folder holds, links what lies outside it and skips invisible items", () => {
    expect(
      projectItems("/repo/src/App/App.csproj", {
        Compile: [{ Identity: "Program.cs" }, { Identity: "Options\\AppOptions.cs" }, { Identity: "options/Other.cs" }],
        None: [{ Identity: "secret.txt", Visible: "False" }],
        Folder: [{ Identity: "Empty\\" }],
        AdditionalFiles: [
          { Identity: "/repo/stylecop.json", Link: "stylecop.json" },
          { Identity: "../Shared/Common.cs" },
        ],
        Content: [{ Identity: "../../shared.json", Link: "Config\\shared.json" }],
      }),
    ).toEqual({
      itemNames: ["Program.cs", "Options", "Empty"],
      linkedItems: [
        { path: "/repo/shared.json", link: "Config/shared.json" },
        { path: "/repo/stylecop.json", link: "stylecop.json" },
        { path: "/repo/src/Shared/Common.cs", link: "Common.cs" },
      ],
    });
  });
});

it("reads a launch profile's arguments as the host's command line does", () => {
  const profile = { profileArgs: String.raw`--in C:\temp\in "C:\My Files\a.txt"` };
  const args = ["--in", String.raw`C:\temp\in`, String.raw`C:\My Files\a.txt`];
  expect(dotnetLaunchArgs(profile, true)).toEqual(args);
  // Arguments of the configuration itself replace the profile's.
  expect(dotnetLaunchArgs({ ...profile, programArgs: String.raw`C:\x 'a b'` }, true)).toEqual([
    String.raw`C:\x`,
    "a b",
  ]);
  expect(dotnetLaunchArgs({ profileArgs: String.raw`a\ b` }, false)).toEqual(["a b"]);
});
