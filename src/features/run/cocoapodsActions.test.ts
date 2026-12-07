import { describe, expect, it } from "vitest";
import { bspAfterInstall, podCommand, podfileFor, podMenu, podsOutOfDate, podsWorkspace } from "./cocoapodsActions";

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
    // The project view's shared install item runs Pod Install.
    expect(podMenu({ paths: ["/p/Podfile"] }, "projectView").map((m) => m.action)).toEqual(["cocoapods.update"]);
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
    const ws = "/p/App.xcworkspace";
    const config = (workspace: string) => JSON.stringify({ name: "xcode build server", workspace });
    expect(bspAfterInstall(ws, config("/p/App.xcodeproj/project.xcworkspace"), false)).toBe("regenerate");
    // A different workspace whose path contains this one's name.
    expect(bspAfterInstall(ws, config("/p/Old/App.xcworkspace"), false)).toBe("regenerate");
    expect(bspAfterInstall(ws, config("/p/MyApp.xcworkspace"), false)).toBe("regenerate");
    expect(bspAfterInstall(ws, config(ws), false)).toBeNull();
    // sourcekit-xcode-bsp's config names no workspace; broken JSON is left alone too.
    expect(bspAfterInstall(ws, JSON.stringify({ name: "sourcekit-xcode-bsp", platform: "iOS" }), false)).toBeNull();
    expect(bspAfterInstall(ws, "{ not json", false)).toBeNull();
    expect(bspAfterInstall(ws, null, false)).toBe("offer");
    expect(bspAfterInstall(ws, null, true)).toBeNull();
    expect(bspAfterInstall(null, config("/p/App.xcodeproj/project.xcworkspace"), false)).toBeNull();
  });
  it("picks the workspace named after the app's project", () => {
    expect(podsWorkspace(["App.xcodeproj", "App.xcworkspace", "Old.xcworkspace", "Podfile"])).toBe("App.xcworkspace");
    expect(podsWorkspace(["Zed.xcodeproj", "Old.xcworkspace", "Zed.xcworkspace"])).toBe("Zed.xcworkspace");
    expect(podsWorkspace(["App.xcodeproj", "B.xcworkspace", "A.xcworkspace"])).toBe("A.xcworkspace");
    expect(podsWorkspace(["App.xcodeproj", "Podfile"])).toBeNull();
  });
});
