// The publish dialog's options against the real `dotnet publish` (SDK 10 and 11).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Sandbox, cliSdks, sandbox } from "./cliTestkit";
import { parsePublishProfile, publishOptions, type PublishSettings } from "./publish";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

const sdks = cliSdks();
it.runIf(sdks.length === 0)("has no SDK 10 or 11 here (CI fails on this)", () => {
  expect(process.env.CI).toBeFalsy();
});

const settings: PublishSettings = {
  profile: "",
  configuration: "Release",
  framework: "",
  runtime: "",
  selfContained: false,
  output: "",
};

describe.each(sdks)("dotnet publish with SDK %s", (sdk) => {
  let sb: Sandbox;
  let app: string;
  const profiles = () => join(app, "Properties", "PublishProfiles");
  const writeProfile = (name: string, body: string) =>
    writeFileSync(join(profiles(), `${name}.pubxml`), `<Project><PropertyGroup>${body}</PropertyGroup></Project>`);
  /** As the backend runs it: in the project folder, naming the project file. */
  const publish = (options: Partial<PublishSettings>) =>
    sb.run(["publish", "App.csproj", "-nologo", ...publishOptions({ ...settings, ...options })], app);
  const target = (dir: string) => JSON.parse(readFileSync(join(dir, "App.deps.json"), "utf8")).runtimeTarget.name;
  const rid = `linux-${process.arch === "arm64" ? "arm64" : "x64"}`;

  beforeAll(() => {
    sb = sandbox(sdk);
    const library = join(sb.root, "Lib");
    app = join(sb.root, "App");
    mkdirSync(library);
    mkdirSync(profiles(), { recursive: true });
    const project = (extra: string) =>
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net${sb.major}.0</TargetFramework>${extra}</PropertyGroup>`;
    writeFileSync(join(library, "Lib.csproj"), `${project("")}</Project>`);
    writeFileSync(join(library, "Lib.cs"), "public static class Lib { public static int One => 1; }\n");
    writeFileSync(
      join(app, "App.csproj"),
      `${project("<OutputType>Exe</OutputType><UseAppHost>false</UseAppHost>")}<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>`,
    );
    writeFileSync(join(app, "Program.cs"), "System.Console.WriteLine(Lib.One);\n");
    writeFileSync(
      join(sb.root, "Demo.slnx"),
      `<Solution><Project Path="App/App.csproj" /><Project Path="Lib/Lib.csproj" /></Solution>`,
    );
  });
  afterAll(() => sb.dispose());

  it("publishes one project of a multi-project solution without a profile", () => {
    const result = publish({ output: "../out folder" });
    expect(result.code, result.out).toBe(0);
    expect(existsSync(join(sb.root, "out folder", "App.dll"))).toBe(true);
    expect(existsSync(join(sb.root, "out folder", "Lib.dll"))).toBe(true);
    const defaulted = publish({});
    expect(defaulted.code, defaulted.out).toBe(0);
    expect(existsSync(join(app, "bin", "Release", `net${sb.major}.0`, "publish", "App.dll"))).toBe(true);
  });

  it("applies the chosen of several profiles, with and without a RuntimeIdentifier", () => {
    writeProfile("Linux", `<PublishDir>../rid/</PublishDir><RuntimeIdentifier>${rid}</RuntimeIdentifier>`);
    writeProfile("My Folder; 100%", "<PublishDir>../plain/</PublishDir>");
    for (const profile of ["Linux", "My Folder; 100%"]) {
      const result = publish({ profile });
      expect(result.code, result.out).toBe(0);
      expect(result.out).not.toContain("NETSDK1198");
    }
    expect(target(join(sb.root, "rid"))).toMatch(new RegExp(`/${rid}$`));
    expect(target(join(sb.root, "plain"))).not.toContain("/");
  });

  it("builds the configuration the profile was last used with", () => {
    writeProfile(
      "Debugging",
      "<PublishDir>../dbg/</PublishDir><LastUsedBuildConfiguration>Debug</LastUsedBuildConfiguration>",
    );
    const parsed = parsePublishProfile("Debugging", readFileSync(join(profiles(), "Debugging.pubxml"), "utf8"))!;
    const result = publish({ profile: parsed.name, configuration: parsed.configuration });
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain(join("bin", "Debug"));
  });

  it("fails on an invalid profile with MSBuild's error", () => {
    writeFileSync(join(profiles(), "Broken.pubxml"), "<Project><PropertyGroup>");
    const result = publish({ profile: "Broken" });
    expect(result.code, result.out).not.toBe(0);
    expect(result.out).toContain("MSB4024");
  });

  it("publishes for a runtime without a profile", () => {
    const result = publish({ runtime: rid, output: "../runtime" });
    expect(result.code, result.out).toBe(0);
    expect(target(join(sb.root, "runtime"))).toMatch(new RegExp(`/${rid}$`));
  });
});
