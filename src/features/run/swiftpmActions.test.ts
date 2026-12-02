import { describe, expect, it } from "vitest";
import { swiftPackageCommand, swiftPackageManifest, swiftPackageMenu } from "./swiftpmActions";

describe("SwiftPM package commands", () => {
  it("runs resolve and update in the manifest's folder", () => {
    for (const operation of ["resolve", "update"] as const) {
      expect(swiftPackageCommand(operation, "/work/app/Package.swift")).toMatchObject({
        kind: "swiftpm",
        command: "swift",
        args: ["package", operation],
        cwd: "/work/app",
        isTest: false,
      });
    }
  });
  it("rejects other files and NULs", () => {
    expect(swiftPackageCommand("resolve", "/work/app/main.swift")).toBeNull();
    expect(swiftPackageCommand("resolve", "/work/app/Package.resolved")).toBeNull();
    expect(swiftPackageCommand("update", "/work/a\0b/Package.swift")).toBeNull();
  });
  it("offers the actions only on a single Package.swift", () => {
    expect(swiftPackageMenu({ paths: ["/p/Package.swift"] }).map((m) => m.action)).toEqual([
      "swift.package.resolve",
      "swift.package.update",
    ]);
    expect(swiftPackageMenu({ paths: ["/p/Package.swift", "/q/Package.swift"] })).toEqual([]);
    expect(swiftPackageMenu({ paths: ["/p/Sources/main.swift"] })).toEqual([]);
  });
  it("falls back to the project root's Package.swift when another file is active", async () => {
    const has = (paths: string[]) => async (p: string) => paths.includes(p);
    expect(await swiftPackageManifest("/p/sub/Package.swift", "/p", has([]))).toBe("/p/sub/Package.swift");
    expect(await swiftPackageManifest("/p/Sources/main.swift", "/p", has(["/p/Package.swift"]))).toBe(
      "/p/Package.swift",
    );
    expect(await swiftPackageManifest("/p/Sources/main.swift", "/p", has([]))).toBeNull();
    expect(await swiftPackageManifest("", undefined, has(["/Package.swift"]))).toBeNull();
  });
});
