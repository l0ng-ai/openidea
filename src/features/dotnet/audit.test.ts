import { afterEach, describe, expect, it, vi } from "vitest";
import * as diagnostics from "@/editor/lsp/diagnostics";
import * as platform from "@/platform/dotnet";
import { commands } from "@/platform/ipc";
import {
  type Audit,
  auditDiagnostics,
  cancelAudit,
  findReference,
  parseDeprecated,
  parseVulnerable,
  resetAudit,
  runAudit,
  useAudit,
} from "./audit";
import { resetCentral } from "./central";
import { resetDotnet, useDotnet } from "./store";

afterEach(() => {
  resetAudit();
  resetCentral();
  resetDotnet();
  vi.restoreAllMocks();
});

const csproj = `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup>
    <PackageReference Include="Demo.Pkg" />
    <PackageReference Update="Other.Pkg" Version="1.0.0" />
  </ItemGroup>
</Project>`;

describe("parsing dotnet list package", () => {
  const fw = (top: unknown[], transitive: unknown[] = []): never =>
    ({
      projects: [{ frameworks: [{ topLevelPackages: top, transitivePackages: transitive }] }],
    }) as never;
  it("collects advisories of every severity, direct and transitive", () => {
    const result = parseVulnerable(
      fw(
        [
          {
            id: "A",
            resolvedVersion: "1.0.0",
            vulnerabilities: [
              { severity: "Low", advisoryurl: "u1" },
              { severity: "Critical", advisoryurl: "u2" },
            ],
          },
        ],
        [
          {
            id: "B",
            resolvedVersion: "2.0.0",
            vulnerabilities: [
              { severity: "Moderate", advisoryurl: "u3" },
              { severity: "High", advisoryurl: "u4" },
            ],
          },
        ],
      ),
    );
    expect(result["a:1.0.0"]!.transitive).toBe(false);
    expect(result["a:1.0.0"]!.advisories.map((a) => a.severity)).toEqual(["Low", "Critical"]);
    expect(result["b:2.0.0"]).toMatchObject({ transitive: true, version: "2.0.0" });
  });
  it("calls a package direct when any target framework references it directly, and merges repeated advisories", () => {
    const vuln = { severity: "High", advisoryurl: "u" };
    const result = parseVulnerable({
      projects: [
        {
          frameworks: [
            { transitivePackages: [{ id: "A", resolvedVersion: "1", vulnerabilities: [vuln] }] },
            { topLevelPackages: [{ id: "A", resolvedVersion: "1", vulnerabilities: [vuln] }] },
          ],
        },
      ],
    });
    expect(result["a:1"]!.transitive).toBe(false);
    expect(result["a:1"]!.advisories).toHaveLength(1);
  });
  it("reads deprecation reasons and the alternative package, and ignores clean packages", () => {
    expect(
      parseDeprecated(
        fw([
          { id: "Old", resolvedVersion: "1", deprecationReasons: ["Legacy"], alternativePackage: { id: "New" } },
          { id: "Fine", resolvedVersion: "1" },
        ]),
      ),
    ).toEqual({ "old:1": { id: "Old", version: "1", reasons: ["Legacy"], alternative: "New" } });
  });
  it("keeps findings of separate resolved versions of the same package", () => {
    const packages = fw([
      { id: "Constructor", resolvedVersion: "1", vulnerabilities: [{ severity: "High", advisoryurl: "u1" }] },
      { id: "Constructor", resolvedVersion: "2", vulnerabilities: [{ severity: "Low", advisoryurl: "u2" }] },
    ]);
    const result = parseVulnerable(packages);
    expect(result["constructor:1"]?.advisories).toEqual([{ severity: "High", url: "u1" }]);
    expect(result["constructor:2"]?.advisories).toEqual([{ severity: "Low", url: "u2" }]);
  });
  it("returns nothing for an empty project", () => {
    expect(parseVulnerable({ projects: [{}] })).toEqual({});
  });
});

describe("locating a reference", () => {
  it("finds Include and Update elements, case-insensitively and with escaped ids", () => {
    expect(findReference(csproj, "demo.pkg", ["PackageReference"])!.start).toEqual({ line: 2, col: 4 });
    expect(findReference(csproj, "Other.Pkg", ["PackageReference"])!.start.line).toBe(3);
    expect(findReference(csproj, "DemoXPkg", ["PackageReference"])).toBeNull();
    expect(findReference(csproj, "Demo.Pkg", ["PackageVersion"])).toBeNull();
  });
  it("uses UTF-16 positions for multiline and single-quoted references", () => {
    const text = "😀 <PackageReference\n  Include='Demo.Pkg' />";
    expect(findReference(text, "Demo.Pkg", ["PackageReference"])).toEqual({
      start: { line: 0, col: 3 },
      end: { line: 1, col: 20 },
    });
  });
  it("skips references inside comments and CDATA", () => {
    const text = `<Project>
  <!-- <PackageReference Include="Demo.Pkg" Version="0.9.0" /> -->
  <!--
    <PackageReference Include="Demo.Pkg" Version="0.8.0" />
  -->
  <Script><![CDATA[ <PackageReference Include="Demo.Pkg" /> ]]></Script>
  <!-- 😀 --> <PackageReference Include="Demo.Pkg" Version="1.0.0" />
  <!-- <PackageReference Include="Old.Pkg" /> -->
</Project>`;
    const start = { line: 6, col: 14 };
    expect(findReference(text, "Demo.Pkg", ["PackageReference"])!.start).toEqual(start);
    expect(findReference(text, null, ["PackageReference"])!.start).toEqual(start);
    expect(findReference(text, "Old.Pkg", ["PackageReference"])).toBeNull();
    const opener = `<Script><![CDATA[ <!-- ]]></Script>\n<PackageReference Include="Demo.Pkg" />\n<!-- note -->`;
    expect(findReference(opener, "Demo.Pkg", ["PackageReference"])!.start).toEqual({ line: 1, col: 0 });
  });
});

describe("Problems for an audit", () => {
  const audit: Audit = {
    vulnerable: {
      "demo.pkg": {
        id: "Demo.Pkg",
        version: "1.0.0",
        transitive: false,
        advisories: [
          { severity: "Low", url: "u1" },
          { severity: "High", url: "u2" },
        ],
      },
      "deep.pkg": {
        id: "Deep.Pkg",
        version: "3.0.0",
        transitive: true,
        advisories: [{ severity: "Moderate", url: "u3" }],
      },
    },
    deprecated: { "other.pkg": { id: "Other.Pkg", version: "1.0.0", reasons: ["Legacy"], alternative: "New.Pkg" } },
  };
  const base = { project: "/r/App.csproj", text: csproj, central: {}, texts: {} };
  it("reports at the PackageReference line with the severity of the worst advisory", () => {
    const out = auditDiagnostics(audit, base).get("/r/App.csproj")!;
    const demo = out.find((d) => d.message.includes("Demo.Pkg"))!;
    expect(demo.severity).toBe("error");
    expect(demo.range.start.line).toBe(2);
    expect(demo.message).toContain("u2");
    expect(demo.source).toBe("NuGet");
    const deprecated = out.find((d) => d.code === "NuGetDeprecated")!;
    expect(deprecated).toMatchObject({ severity: "warning", range: { start: { line: 3 } } });
    expect(deprecated.message).toContain("New.Pkg");
  });
  it("reports at the active entry when an older one is commented out above it", () => {
    const commented = (tag: string) => `<!-- <${tag} Include="Demo.Pkg" Version="0.9.0" /> -->\n`;
    const text = commented("PackageReference") + csproj;
    const own = auditDiagnostics(audit, { ...base, text }).get("/r/App.csproj")!;
    // Demo.Pkg, the transitive Deep.Pkg on the first reference, then the deprecated Other.Pkg.
    expect(own.map((d) => d.range.start.line)).toEqual([3, 3, 4]);

    const props = "/r/Directory.Packages.props";
    const central = auditDiagnostics(audit, {
      ...base,
      central: { "demo.pkg": { file: props } },
      texts: { [props]: `${commented("PackageVersion")}<PackageVersion Include="Demo.Pkg" Version="1.0.0" />` },
    }).get(props)!;
    expect(central.map((d) => d.range.start.line)).toEqual([1]);
  });
  it("puts a transitive package on the project's first reference unless it is pinned", () => {
    const out = auditDiagnostics(audit, base).get("/r/App.csproj")!;
    const deep = out.find((d) => d.message.includes("Deep.Pkg"))!;
    expect(deep.range.start.line).toBe(2);
    expect(deep.severity).toBe("warning");
    expect(deep.message).toMatch(/^Transitive/);
    const props = `<Project>\n<ItemGroup>\n  <PackageVersion Include="Deep.Pkg" Version="3.0.0" />\n</ItemGroup></Project>`;
    const pinned = auditDiagnostics(audit, {
      ...base,
      central: { "deep.pkg": { file: "/r/Directory.Packages.props" } },
      texts: { "/r/Directory.Packages.props": props },
    });
    expect(pinned.get("/r/Directory.Packages.props")![0]).toMatchObject({ range: { start: { line: 2 } } });
  });
  it("reports at the PackageVersion line of Directory.Packages.props under central management", () => {
    const props = `<Project>\n<ItemGroup>\n  <PackageVersion Include="Demo.Pkg" Version="1.0.0" />\n</ItemGroup></Project>`;
    const out = auditDiagnostics(
      { vulnerable: audit.vulnerable, deprecated: {} },
      {
        ...base,
        central: { "demo.pkg": { file: "/r/Directory.Packages.props" } },
        texts: { "/r/Directory.Packages.props": props },
      },
    );
    const d = out.get("/r/Directory.Packages.props")!.find((x) => x.message.includes("Demo.Pkg"))!;
    expect(d.range.start.line).toBe(2);
  });
  it("maps every severity", () => {
    const one = (severity: string) =>
      auditDiagnostics(
        {
          vulnerable: {
            "demo.pkg": { id: "Demo.Pkg", version: "1", transitive: false, advisories: [{ severity, url: "u" }] },
          },
          deprecated: {},
        },
        base,
      ).get("/r/App.csproj")![0]!.severity;
    expect([one("Low"), one("Moderate"), one("High"), one("Critical")]).toEqual(["info", "warning", "error", "error"]);
  });
});

describe("running an audit", () => {
  const select = () =>
    useDotnet.setState({
      selected: "/r/App.csproj",
      model: { projects: [{ path: "/r/App.csproj" } as never], solutions: [] },
    });
  const mockFiles = () =>
    vi.spyOn(commands, "fsReadText").mockImplementation(async () => ({ status: "ok", data: csproj }));
  const vulnJson = JSON.stringify({
    projects: [
      {
        frameworks: [
          {
            topLevelPackages: [
              { id: "Demo.Pkg", resolvedVersion: "1.0.0", vulnerabilities: [{ severity: "High", advisoryurl: "u" }] },
            ],
          },
        ],
      },
    ],
  });
  const emptyJson = '{"projects":[]}';

  it("caches the result per project and publishes then clears Problems", async () => {
    select();
    mockFiles();
    const set = vi.spyOn(diagnostics, "setFileDiagnostics").mockImplementation(() => {});
    const run = vi
      .spyOn(platform, "dotnet")
      .mockImplementation(async (args) => (args.includes("--vulnerable") ? vulnJson : emptyJson));
    expect(await runAudit()).toBe(true);
    expect(run.mock.calls.map((c) => c[0].filter((a) => a.startsWith("--")).join(" "))).toEqual([
      "--vulnerable --include-transitive --format",
      "--deprecated --format",
    ]);
    expect(useAudit.getState().results["/r/App.csproj"]!.vulnerable["demo.pkg:1.0.0"]).toBeTruthy();
    expect(set).toHaveBeenCalledWith("/r/App.csproj", "NuGet", [expect.objectContaining({ severity: "error" })]);
    // Fixed: the next run reports nothing and the old Problems go away.
    run.mockImplementation(async () => emptyJson);
    await runAudit();
    expect(set).toHaveBeenLastCalledWith("/r/App.csproj", "NuGet", []);
    resetAudit();
    expect(useAudit.getState().results).toEqual({});
  });
  it("drops a result after cancellation and after a workspace switch", async () => {
    select();
    mockFiles();
    const set = vi.spyOn(diagnostics, "setFileDiagnostics").mockImplementation(() => {});
    const pending: Array<(s: string) => void> = [];
    vi.spyOn(platform, "dotnet").mockImplementation(() => new Promise((r) => pending.push(r)));
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const flush = async () => {
      // One round per awaited CLI call of the audit.
      for (const _ of [1, 2, 3, 4]) {
        pending.splice(0).forEach((r) => r(vulnJson));
        await tick(); // oxlint-disable-line no-await-in-loop
      }
    };
    const first = runAudit();
    cancelAudit();
    await flush();
    expect(await first).toBe(false);
    const second = runAudit();
    resetAudit();
    await flush();
    expect(await second).toBe(false);
    expect(set).not.toHaveBeenCalled();
    expect(useAudit.getState()).toMatchObject({ busy: false, error: "", results: {} });
  });
  it("reports a CLI failure and keeps the previous result", async () => {
    select();
    mockFiles();
    vi.spyOn(diagnostics, "setFileDiagnostics").mockImplementation(() => {});
    vi.spyOn(platform, "dotnet").mockResolvedValueOnce(vulnJson).mockResolvedValueOnce(emptyJson);
    await runAudit();
    vi.spyOn(platform, "dotnet").mockRejectedValue(new Error("error: No such host is known"));
    expect(await runAudit()).toBe(false);
    expect(useAudit.getState().error).toMatch(/No such host/);
    expect(useAudit.getState().results["/r/App.csproj"]).toBeTruthy();
  });
});
