import { describe, expect, it } from "vitest";
import {
  isModuleLocation,
  linkMavenModule,
  mavenParentOptions,
  moduleBuildFiles,
  withNewModule,
} from "./projectModules";

describe("new modules", () => {
  it("lists every Maven module as a parent choice", () => {
    const model = {
      maven: {
        projects: [
          {
            pom: "pom.xml",
            dir: "",
            artifactId: "root",
            displayName: "Root",
            groupId: "org.example",
            version: "1.0",
            packaging: "pom",
          },
          {
            pom: "app/pom.xml",
            dir: "app",
            artifactId: "app",
            displayName: "App",
            groupId: "org.example",
            version: "1.0",
            packaging: "jar",
          },
        ],
      },
    } as never;
    expect(mavenParentOptions(model, "/p")).toEqual([
      expect.objectContaining({ value: "/p/pom.xml", label: "Root", artifactId: "root" }),
      expect.objectContaining({ value: "/p/app/pom.xml", label: "App (app)", artifactId: "app", packaging: "jar" }),
    ]);
  });
  it("links a generated child POM to the selected aggregator", () => {
    const linked = linkMavenModule(
      "<project>\n    <groupId>org.example</groupId>\n    <artifactId>root</artifactId>\n    <version>1</version>\n</project>\n",
      "<project>\n    <modelVersion>4.0.0</modelVersion>\n    <groupId>org.example</groupId>\n    <artifactId>child</artifactId>\n    <version>1</version>\n</project>\n",
      {
        value: "/p/pom.xml",
        label: "root",
        groupId: "org.example",
        artifactId: "root",
        version: "1",
        packaging: "pom",
      },
      "/p/pom.xml",
      "/p/services/child/pom.xml",
    );
    expect(linked.parentText).toContain("<module>services/child</module>");
    expect(linked.childText).toContain("<relativePath>../../pom.xml</relativePath>");
    expect(linked.childText).toContain("<artifactId>root</artifactId>");
  });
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
