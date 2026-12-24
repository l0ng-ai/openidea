import { afterEach, describe, expect, it, vi } from "vitest";
import * as platform from "@/platform/dotnet";
import {
  cancelCentral,
  checkUpdates,
  compareVersions,
  parseCentral,
  parseOutdated,
  refreshCentral,
  resetCentral,
  useCentral,
} from "./central";
import { resetDotnet, useDotnet } from "./store";

afterEach(() => {
  resetCentral();
  resetDotnet();
  vi.restoreAllMocks();
});

describe("central package state", () => {
  it("reports where each PackageVersion is defined and any VersionOverride", () => {
    const info = parseCentral({
      Properties: { ManagePackageVersionsCentrally: "true", CentralPackageTransitivePinningEnabled: "True" },
      Items: {
        PackageVersion: [
          { Identity: "Demo.Pkg", Version: "1.0.0", DefiningProjectFullPath: "/r/Directory.Packages.props" },
        ],
        PackageReference: [{ Identity: "Other", VersionOverride: "2.0.0" }, { Identity: "Demo.Pkg" }],
      },
    });
    expect(info).toEqual({
      enabled: true,
      pinning: true,
      versions: { "demo.pkg": { version: "1.0.0", file: "/r/Directory.Packages.props" } },
      overrides: { other: "2.0.0" },
    });
  });
  it("ignores the items when central management is off", () => {
    const info = parseCentral({
      Properties: { ManagePackageVersionsCentrally: "" },
      Items: { PackageVersion: [{ Identity: "X", Version: "1" }] },
    });
    expect(info.enabled).toBe(false);
    expect(info.versions).toEqual({});
  });
});

describe("outdated packages", () => {
  it("keeps the newest latest version across target frameworks and skips current packages", () => {
    const latest = parseOutdated({
      projects: [
        {
          frameworks: [
            {
              topLevelPackages: [
                { id: "A", resolvedVersion: "1.0.0", latestVersion: "1.2.0" },
                { id: "B", resolvedVersion: "2.0.0", latestVersion: "2.0.0" },
              ],
            },
            {
              topLevelPackages: [{ id: "A", resolvedVersion: "1.0.0", latestVersion: "1.10.0" }],
              transitivePackages: [{ id: "T", resolvedVersion: "1", latestVersion: "1.1" }],
            },
          ],
        },
      ],
    });
    expect(latest).toEqual({ a: "1.10.0", t: "1.1" });
  });
  it("takes no version from the text shown for a package missing from the sources", () => {
    // The CLI translates the text.
    const missing = (id: string, resolvedVersion: string, latestVersion = "Not found at the sources") => ({
      id,
      resolvedVersion,
      latestVersion,
    });
    const latest = parseOutdated({
      projects: [
        {
          frameworks: [
            {
              topLevelPackages: [
                missing("Pre", "1.0.0-beta.1"),
                missing("Stable", "1.0.0"),
                missing("Translated", "1.0.0-beta.1", "Nicht in den Quellen gefunden"),
                missing("Mixed", "1.0.0-beta.1"),
              ],
              transitivePackages: [missing("Transitive", "0.0.0-dev")],
            },
            { topLevelPackages: [{ id: "Mixed", resolvedVersion: "1.0.0-beta.1", latestVersion: "1.0.0-beta.2" }] },
          ],
        },
      ],
    });
    expect(latest).toEqual({ mixed: "1.0.0-beta.2" });
  });
  it("orders versions by SemVer precedence", () => {
    expect(compareVersions("1.10.0", "1.2.0")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0", "2.0.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0-beta.10", "2.0.0-beta.2")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0-beta", "2.0.0-beta.1")).toBeLessThan(0);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0+a", "1.0.0+b")).toBe(0);
  });
});

describe("running", () => {
  const select = () =>
    useDotnet.setState({
      selected: "/r/App.csproj",
      model: { projects: [{ path: "/r/App.csproj" } as never], solutions: [] },
    });
  it("surfaces a CLI failure and clears busy", async () => {
    select();
    vi.spyOn(platform, "dotnet").mockRejectedValue(new Error("MSB4025: The project file could not be loaded"));
    await refreshCentral();
    expect(useCentral.getState().error).toMatch(/MSB4025/);
    expect(useCentral.getState().busy).toBe(false);
  });
  it("drops a result that arrives after cancellation or a workspace switch", async () => {
    select();
    let done!: (s: string) => void;
    vi.spyOn(platform, "dotnet").mockImplementation(() => new Promise((r) => (done = r)));
    const first = checkUpdates();
    cancelCentral();
    done('{"projects":[]}');
    await first;
    expect(useCentral.getState().checked).toBe(false);
    const second = checkUpdates();
    resetCentral();
    done('{"projects":[]}');
    await second;
    expect(useCentral.getState().checked).toBe(false);
    expect(useCentral.getState().busy).toBe(false);
  });
  it("checks versions while the newly opened tool window loads metadata", async () => {
    select();
    let finish!: (value: string) => void;
    vi.spyOn(platform, "dotnet").mockImplementation((args) =>
      args[0] === "list"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve('{"Properties":{"ManagePackageVersionsCentrally":"true"}}'),
    );
    const checking = checkUpdates();
    await refreshCentral();
    expect(useCentral.getState().info?.enabled).toBe(true);
    expect(useCentral.getState().busy).toBe(true);
    finish('{"projects":[]}');
    await checking;
    expect(useCentral.getState().checked).toBe(true);
  });

  it("passes --include-prerelease only when asked", async () => {
    select();
    const run = vi.spyOn(platform, "dotnet").mockResolvedValue('{"projects":[]}');
    await checkUpdates();
    expect(run.mock.calls[0]![0]).not.toContain("--include-prerelease");
    useCentral.setState({ prerelease: true });
    await checkUpdates();
    expect(run.mock.calls[1]![0]).toContain("--include-prerelease");
  });
});
