import { describe, expect, it } from "vitest";
import { swiftPackageCommand, swiftPackageMenu } from "./swiftpmActions";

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
});
