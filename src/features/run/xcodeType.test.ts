import { describe, expect, it } from "vitest";
import { xcodeType } from "./xcodeType";

describe("Xcode run configurations", () => {
  it("name what is built the way detection does", () => {
    expect(xcodeType.commandLine({ container: "App.xcworkspace", scheme: "App", configuration: "Staging" })).toEqual({
      command: "xcodebuild",
      args: ["-workspace", "App.xcworkspace", "-scheme", "App", "-configuration", "Staging"],
    });
    expect(xcodeType.commandLine({ container: "App.xcodeproj", scheme: "App", simulator: "U1" })!.args).toEqual([
      "-project",
      "App.xcodeproj",
      "-scheme",
      "App",
    ]);
    expect(xcodeType.commandLine({ container: "App.xcodeproj" })).toBeNull();
  });
});
