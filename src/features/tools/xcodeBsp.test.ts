import { describe, expect, it } from "vitest";
import { bspStep } from "./xcodeBsp";

describe("Xcode build server config on project open", () => {
  const tool = { tool: "xcode-build-server" };
  const missing = { tool: null };
  it("generates the config without asking when a generator is on PATH", () => {
    expect(bspStep(true, tool, false, false)).toBe("generate");
  });
  it("hints how to install xcode-build-server when it is missing", () => {
    expect(bspStep(true, missing, false, false)).toBe("hint");
  });
  it("runs nothing in an untrusted project", () => {
    expect(bspStep(false, tool, false, false)).toBeNull();
    expect(bspStep(false, missing, false, true)).toBeNull();
  });
  it("leaves a project that already has a config alone", () => {
    // The backend reports no setup when buildServer.json or .bsp/ exists.
    expect(bspStep(true, null, false, true)).toBeNull();
  });
  it("does not repeat a failed generation or the hint on every open, only when asked again", () => {
    expect(bspStep(true, tool, true, false)).toBeNull();
    expect(bspStep(true, missing, true, false)).toBeNull();
    expect(bspStep(true, tool, true, true)).toBe("generate");
    expect(bspStep(true, missing, true, true)).toBe("hint");
  });
});
