import { describe, expect, it } from "vitest";
import { bspAfterInstall, podCommand, podfileFor, podMenu, podsOutOfDate } from "./cocoapodsActions";

describe("CocoaPods actions", () => {
  it("runs pod install and update in the Podfile's folder", () => {
    for (const operation of ["install", "update"] as const) {
      expect(podCommand(operation, "/work/app/Podfile", "/opt/homebrew/bin/pod")).toMatchObject({
        command: "/opt/homebrew/bin/pod",
        args: [operation],
        cwd: "/work/app",
        isTest: false,
      });
    }
  });
  it("rejects other files and NULs", () => {
    expect(podCommand("install", "/work/app/Podfile.lock")).toBeNull();
    expect(podCommand("install", "/work/app/MyPodfile")).toBeNull();
    expect(podCommand("update", "/work/a\0b/Podfile")).toBeNull();
  });
  it("offers the actions only on a single Podfile", () => {
    expect(podMenu({ paths: ["/p/Podfile"] }).map((m) => m.action)).toEqual(["cocoapods.install", "cocoapods.update"]);
    expect(podMenu({ paths: ["/p/Podfile", "/q/Podfile"] })).toEqual([]);
    expect(podMenu({ paths: ["/p/App/AppDelegate.swift"] })).toEqual([]);
  });
  it("falls back to the project root's Podfile when another file is active", async () => {
    const has = (paths: string[]) => async (p: string) => paths.includes(p);
    expect(await podfileFor("/p/ios/Podfile", "/p", has([]))).toBe("/p/ios/Podfile");
    expect(await podfileFor("/p/App/main.swift", "/p", has(["/p/Podfile"]))).toBe("/p/Podfile");
    expect(await podfileFor("/p/App/main.swift", "/p", has([]))).toBeNull();
    expect(await podfileFor("", undefined, has(["/Podfile"]))).toBeNull();
  });
  it("finds out-of-date pods from the lock files", () => {
    expect(podsOutOfDate("PODS: [A]", "PODS: [A]")).toBe(false);
    expect(podsOutOfDate("PODS: [A]", "PODS: [B]")).toBe(true);
    expect(podsOutOfDate("PODS: [A]", null)).toBe(true);
    expect(podsOutOfDate(null, null)).toBe(false);
  });
  it("points the build server config at the new workspace", () => {
    const project = '{"workspace": "/p/App.xcodeproj/project.xcworkspace"}';
    const workspace = '{"workspace": "/p/App.xcworkspace"}';
    expect(bspAfterInstall("App.xcworkspace", project, false)).toBe("regenerate");
    expect(bspAfterInstall("App.xcworkspace", workspace, false)).toBeNull();
    expect(bspAfterInstall("App.xcworkspace", null, false)).toBe("offer");
    expect(bspAfterInstall("App.xcworkspace", null, true)).toBeNull();
    expect(bspAfterInstall(null, project, false)).toBeNull();
  });
});
