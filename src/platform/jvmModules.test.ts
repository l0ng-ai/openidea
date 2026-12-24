import { describe, expect, it } from "vitest";
import type { BuildModel } from "@/platform/ipc";
import { jvmModules, moduleOf } from "./jvmModules";

const maven = (dir: string, displayName: string, packaging = "jar") => ({
  dir,
  displayName,
  artifactId: displayName,
  packaging,
  dependencies: [],
  plugins: [],
});
const gradle = (dir: string, name: string) => ({ dir, name, tasks: [] });
const model = (m: unknown[], g: unknown[] = []) =>
  ({
    maven: m.length ? { projects: m } : null,
    gradle: g.length ? [{ projects: g }] : [],
    sbt: [],
  }) as never as BuildModel;
const MULTI = model([maven("", "shop", "pom"), maven("core", "shop-core"), maven("core/api", "shop-api")]);

describe("JVM modules", () => {
  it("leaves out pom packaging unless there is nothing else, and names modules like the build does", () => {
    expect(jvmModules(MULTI, "p").map((m) => m.name)).toEqual(["shop-core", "shop-api"]);
    expect(jvmModules(model([maven("", "dist", "pom")]), "p")).toEqual([{ dir: "", name: "dist" }]);
    expect(jvmModules(model([], [gradle("", ""), gradle("libs/a", "")]), "p").map((m) => m.name)).toEqual(["p", "a"]);
    expect(jvmModules(model([]), "p")).toEqual([]);
  });

  it("finds the innermost module of a file", () => {
    const modules = ["", "core", "core/api", "/w/ext"].map((dir) => ({ dir, name: dir }));
    const of = (file: string | null) => moduleOf(file, modules)?.dir;
    expect(of("core/api/src/A.java")).toBe("core/api");
    expect(of("core-old/src/A.java")).toBeUndefined();
    expect(of("/w/ext/src/A.java")).toBe("/w/ext");
    expect(of("src/main/java/A.java")).toBe("");
    expect(of("build.gradle")).toBeUndefined();
    expect(of(null)).toBeUndefined();
    expect(moduleOf(null, modules.slice(1, 2))?.dir).toBe("core");
  });
});
