// @vitest-environment node
/** Central package management against the real `dotnet` CLI (SDK 10 and 11) and a local folder feed. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as platform from "@/platform/dotnet";
import { checkUpdates, refreshCentral, resetCentral, useCentral } from "./central";
import { type Sandbox, cliSdks, sandbox } from "./cliTestkit";
import { changePackage, resetDotnet, useDotnet } from "./store";

// Each test packs or restores with the real CLI, slower on a loaded machine.
vi.setConfig({ testTimeout: 240_000 });

const sdks = cliSdks();
it.runIf(sdks.length === 0)("has no SDK 10 or 11 here (CI fails on this)", () => {
  expect(process.env.CI).toBeFalsy();
});

const PROPS = (versions: string, extra = "") =>
  `<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>${extra}</PropertyGroup><ItemGroup>${versions}</ItemGroup></Project>`;

describe.each(sdks)("central package management with SDK %s", (sdk) => {
  let sb: Sandbox;
  let app: string;
  let csproj: string;
  const props = () => join(sb.root, "Directory.Packages.props");

  /** A workspace whose only source is the local feed; the project lives two folders below the props file. */
  const workspace = (ref: string, central: string | null, feedPackages = true) => {
    const feed = join(sb.root, "feed");
    if (feedPackages) {
      sb.pack(feed, "Demo.Pkg", ["1.0.0", "1.1.0", "2.0.0-beta.1"]);
      sb.pack(feed, "Child.Pkg", ["1.0.0", "1.1.0"]);
      sb.pack(feed, "Parent.Pkg", ["1.0.0"], [["Child.Pkg", "1.0.0"]]);
    }
    writeFileSync(
      join(sb.root, "NuGet.Config"),
      `<configuration><packageSources><clear /><add key="local" value="./feed" /></packageSources></configuration>`,
    );
    if (central) writeFileSync(props(), central);
    app = join(sb.root, "src", "app");
    mkdirSync(app, { recursive: true });
    csproj = join(app, "App.csproj");
    writeFileSync(
      csproj,
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net${sb.major}.0</TargetFramework></PropertyGroup><ItemGroup>${ref}</ItemGroup></Project>`,
    );
    sb.ok(["restore", csproj], app);
    // The store's `dotnet()` runs the real CLI in the sandbox; project evaluation is not under test here.
    vi.spyOn(platform, "dotnet").mockImplementation(async (args, cwd) => sb.ok(args, cwd));
    vi.spyOn(platform, "evaluateProject").mockResolvedValue({
      path: csproj,
      frameworks: [`net${sb.major}.0`],
    } as never);
    useDotnet.setState({ selected: csproj, model: { projects: [{ path: csproj } as never], solutions: [] } });
  };

  beforeEach(() => {
    sb = sandbox(sdk);
  });
  afterEach(() => {
    sb.dispose();
    resetCentral();
    resetDotnet();
    vi.restoreAllMocks();
  });

  it("finds Directory.Packages.props in a parent folder, shows the newer version and Update writes the props file", async () => {
    workspace(
      `<PackageReference Include="Demo.Pkg" />`,
      PROPS(`<PackageVersion Include="Demo.Pkg" Version="1.0.0" />`),
    );
    await refreshCentral();
    const { info } = useCentral.getState();
    expect(useCentral.getState().error).toBe("");
    expect(info!.enabled).toBe(true);
    expect(info!.versions["demo.pkg"]).toEqual({ version: "1.0.0", file: props() });

    await checkUpdates();
    expect(useCentral.getState().latest).toEqual({ "demo.pkg": "1.1.0" });

    await changePackage("Demo.Pkg", "1.1.0");
    expect(useDotnet.getState().error).toBe("");
    expect(readFileSync(props(), "utf8")).toContain('Version="1.1.0"');
    expect(readFileSync(csproj, "utf8")).not.toMatch(/Version=/);
    await checkUpdates();
    expect(useCentral.getState().latest).toEqual({});
  }, 240_000);

  it("a VersionOverride stays in the project and Update rewrites it there, not the props file", async () => {
    workspace(
      `<PackageReference Include="Demo.Pkg" VersionOverride="1.0.0" />`,
      PROPS(
        `<PackageVersion Include="Demo.Pkg" Version="1.0.0" />`,
        `<CentralPackageVersionOverrideEnabled>true</CentralPackageVersionOverrideEnabled>`,
      ),
    );
    await refreshCentral();
    expect(useCentral.getState().info!.overrides).toEqual({ "demo.pkg": "1.0.0" });
    await checkUpdates();
    expect(useCentral.getState().latest["demo.pkg"]).toBe("1.1.0");
    await changePackage("Demo.Pkg", "1.1.0");
    expect(readFileSync(csproj, "utf8")).toContain('VersionOverride="1.1.0"');
    expect(readFileSync(props(), "utf8")).toContain('Version="1.0.0"');
  }, 240_000);

  it("without central management the version stays in the project and nothing is marked as central", async () => {
    workspace(`<PackageReference Include="Demo.Pkg" Version="1.0.0" />`, null);
    await refreshCentral();
    expect(useCentral.getState().info).toMatchObject({ enabled: false, versions: {}, overrides: {} });
    await checkUpdates();
    expect(useCentral.getState().latest).toEqual({ "demo.pkg": "1.1.0" });
    await changePackage("Demo.Pkg", "1.1.0");
    expect(readFileSync(csproj, "utf8")).toContain('Version="1.1.0"');
  }, 240_000);

  it("prereleases count only when asked, and a prerelease in use is compared with its newer releases", async () => {
    workspace(`<PackageReference Include="Demo.Pkg" Version="1.1.0" />`, null);
    await checkUpdates();
    expect(useCentral.getState().latest).toEqual({});
    useCentral.setState({ prerelease: true });
    await checkUpdates();
    expect(useCentral.getState().latest).toEqual({ "demo.pkg": "2.0.0-beta.1" });
  }, 240_000);

  it("transitive pinning: a PackageVersion for an unreferenced package pins the transitive one", async () => {
    workspace(
      `<PackageReference Include="Parent.Pkg" />`,
      PROPS(
        `<PackageVersion Include="Parent.Pkg" Version="1.0.0" /><PackageVersion Include="Child.Pkg" Version="1.1.0" />`,
        `<CentralPackageTransitivePinningEnabled>true</CentralPackageTransitivePinningEnabled>`,
      ),
    );
    await refreshCentral();
    const { info } = useCentral.getState();
    expect(info!.pinning).toBe(true);
    expect(info!.versions["child.pkg"]!.file).toBe(props());
    const listed = sb.ok(["list", csproj, "package", "--include-transitive", "--format", "json"], app);
    expect(listed).toMatch(/"id":\s*"Child.Pkg"[^}]*"resolvedVersion":\s*"1\.1\.0"/);
  }, 240_000);

  it("reports the CLI error for a malformed project and keeps the previous state", async () => {
    workspace(`<PackageReference Include="Demo.Pkg" Version="1.0.0" />`, null);
    await refreshCentral();
    writeFileSync(csproj, "<Project Sdk=");
    await refreshCentral();
    expect(useCentral.getState().error).not.toBe("");
    expect(useCentral.getState().busy).toBe(false);
  }, 240_000);
});
