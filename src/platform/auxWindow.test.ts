import { describe, expect, it } from "vitest";
import { auxiliaryWindow } from "./auxWindow";
import capability from "../../src-tauri/capabilities/default.json";
import bridgeCapability from "../../src-tauri/capabilities/e2e.json";

describe("auxiliaryWindow", () => {
  it("reads the kind and parent from the label", () => {
    expect(auxiliaryWindow("settings-main")).toEqual({ kind: "settings", parent: "main" });
    expect(auxiliaryWindow("settings-project-2")).toEqual({ kind: "settings", parent: "project-2" });
    expect(auxiliaryWindow("comparison-main-0")).toEqual({ kind: "comparison", parent: "main" });
    expect(auxiliaryWindow("comparison-project-2-14")).toEqual({ kind: "comparison", parent: "project-2" });
    expect(auxiliaryWindow("diff-main-0")).toEqual({ kind: "diff", parent: "main" });
    expect(auxiliaryWindow("diff-project-2-14")).toEqual({ kind: "diff", parent: "project-2" });
    expect(auxiliaryWindow("editor-main-0")).toEqual({ kind: "editor", parent: "main" });
    expect(auxiliaryWindow("editor-project-2-14")).toEqual({ kind: "editor", parent: "project-2" });
    expect(auxiliaryWindow("deployment-project-2")).toEqual({ kind: "deployment", parent: "project-2" });
    expect(auxiliaryWindow("new-project-main")).toEqual({ kind: "new-project", parent: "main" });
    expect(auxiliaryWindow("new-project-project-2")).toEqual({ kind: "new-project", parent: "project-2" });
    expect(auxiliaryWindow("clone-main")).toEqual({ kind: "clone", parent: "main" });
    expect(auxiliaryWindow("connect-project-2")).toEqual({ kind: "connect", parent: "project-2" });
    expect(auxiliaryWindow("run-configs-main")).toEqual({ kind: "run-configs", parent: "main" });
    expect(auxiliaryWindow("run-configs-project-2")).toEqual({ kind: "run-configs", parent: "project-2" });
  });

  it.each(["settings", "comparison", "diff", "editor", "deployment", "new-project", "clone", "connect", "run-configs"])(
    "grants %s windows permission to close",
    (kind) => {
      expect(capability.windows).toContain(`${kind}-*`);
      expect(bridgeCapability.windows).toContain(`${kind}-*`);
      expect(capability.permissions).toContain("core:window:allow-close");
      expect(capability.permissions).toContain("core:window:allow-destroy");
    },
  );

  it("leaves project windows and malformed labels alone", () => {
    for (const label of [
      "",
      "main",
      "project-1",
      "settings-",
      "run-configs-",
      "comparison-main",
      "comparison-main-x",
    ]) {
      expect(auxiliaryWindow(label)).toBeNull();
    }
  });
});
