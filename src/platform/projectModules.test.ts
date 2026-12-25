import { describe, expect, it } from "vitest";
import { isModuleLocation, moduleBuildFiles, withNewModule } from "./projectModules";

describe("new modules", () => {
  it("links generated Maven and Gradle builds", () => {
    expect(moduleBuildFiles("/p", "/p/api", ["pom.xml", "src"])).toEqual({ maven: "/p/api/pom.xml", gradle: null });
    expect(moduleBuildFiles("/p", "/p/api", ["settings.gradle.kts"])).toEqual({ maven: null, gradle: "/p/api" });
    expect(moduleBuildFiles("/p", "/p/api", [])).toEqual({ maven: null, gradle: null });
  });
  it("registers a nested module and keeps the existing project configuration", () => {
    const next = withNewModule(
      { sourceRoots: ["src"], modules: { core: { jdk: "/jdk" } } },
      "/p",
      "/p/app/api",
      "/jdk-21",
    );
    expect(next.sourceRoots).toEqual(["src"]);
    expect(next.modules.core?.jdk).toBe("/jdk");
    expect(next.modules["app/api"]).toMatchObject({ dependencies: [], jdk: "/jdk-21" });
  });

  it("normalizes Windows paths and rejects root, sibling and traversal locations", () => {
    expect(withNewModule({}, "D:/project", "D:\\project\\child").modules.child).toBeDefined();
    for (const path of ["/p", "/p-other/child", "/p/../outside", "/p/child/../../outside"])
      expect(isModuleLocation("/p", path)).toBe(false);
  });
});
