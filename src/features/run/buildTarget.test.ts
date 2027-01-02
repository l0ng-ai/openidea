import { describe, expect, it } from "vitest";
import type { GradleModel, RunConfig } from "@/platform/ipc";
import { moduleOutputDirs, modulesRunFrom, useBuildModel } from "@/platform/buildModel";
import { attachedModule, selectedBuildTarget } from "./buildTarget";

const cfg = (overrides: Partial<RunConfig>): RunConfig => ({
  id: "id",
  name: "App",
  kind: "application",
  command: "java",
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  ...overrides,
});

const GRADLE: GradleModel = {
  dir: "",
  command: "./gradlew",
  env: {},
  javaVersion: null,
  projects: [
    { path: ":", name: "root", dir: "", buildFile: "build.gradle.kts", tasks: [] },
    { path: ":services:api", name: "api", dir: "services/api", buildFile: "services/api/build.gradle.kts", tasks: [] },
  ],
  syncedAt: null,
  syncError: null,
  stale: false,
};

describe("selectedBuildTarget", () => {
  it("resolves the modules of a project on a network share", () => {
    const root = "//?/UNC/nas/work/app";
    for (const module of ["api", `${root}/api`]) {
      const app = cfg({ module });
      expect(selectedBuildTarget(app, [app], root).target, module).toBe(`${root}/api`);
    }
  });

  it("resolves Java and Spring Boot application modules against the project root", () => {
    const sub = cfg({ name: "App", kind: "application", module: "fixtures/java-app" });
    expect(selectedBuildTarget(sub, [sub], "/repo")).toEqual({
      cmake: null,
      target: "/repo/fixtures/java-app",
      name: "App",
    });

    const rootApp = cfg({ name: "BootApp", kind: "spring-boot", module: "" });
    expect(selectedBuildTarget(rootApp, [rootApp], "/repo")).toEqual({
      cmake: null,
      target: "/repo",
      name: "BootApp",
    });

    const external = cfg({ name: "Sibling", kind: "application", module: "/ws/member-a" });
    expect(selectedBuildTarget(external, [external], "/ws")).toEqual({
      cmake: null,
      target: "/ws/member-a",
      name: "Sibling",
    });

    const legacy = cfg({ name: "Legacy", kind: "application", module: undefined, cwd: null });
    expect(selectedBuildTarget(legacy, [legacy], "/repo")).toEqual({
      cmake: null,
      target: null,
      name: null,
    });
  });

  it("resolves Maven, Gradle, JUnit, Tomcat, Cargo, Go, and .NET targets", () => {
    const mavenPl = cfg({ name: "mvn api", kind: "maven", cwd: null, args: ["-pl", "services/api", "test"] });
    expect(selectedBuildTarget(mavenPl, [mavenPl], "/repo")).toEqual({
      cmake: null,
      target: "/repo/services/api",
      name: "mvn api",
    });

    const mavenRoot = cfg({ name: "mvn package", kind: "maven", cwd: null, args: ["package"] });
    expect(selectedBuildTarget(mavenRoot, [mavenRoot], "/repo")).toEqual({
      cmake: null,
      target: "/repo",
      name: "mvn package",
    });

    const gradleTask = cfg({ name: "api tests", kind: "gradle", cwd: null, args: [":services:api:test"] });
    expect(selectedBuildTarget(gradleTask, [gradleTask], "/repo", [GRADLE])).toEqual({
      cmake: null,
      target: "/repo/services/api",
      name: "api tests",
    });

    const gradleSub = cfg({ name: "gradle run", kind: "gradle", cwd: "fixtures/kotlin-gradle", args: ["run"] });
    expect(selectedBuildTarget(gradleSub, [gradleSub], "/repo")).toEqual({
      cmake: null,
      target: "/repo/fixtures/kotlin-gradle",
      name: "gradle run",
    });

    const junitRoot = cfg({ name: "AppTest", kind: "junit", params: { module: "." } });
    expect(selectedBuildTarget(junitRoot, [junitRoot], "/repo")).toEqual({
      cmake: null,
      target: "/repo",
      name: "AppTest",
    });

    const tomcat = cfg({ name: "Tomcat", kind: "tomcat", cwd: "web" });
    expect(selectedBuildTarget(tomcat, [tomcat], "/repo")).toEqual({
      cmake: null,
      target: "/repo/web",
      name: "Tomcat",
    });

    const dotnet = cfg({ name: "WebApi", kind: "dotnet", params: { project: "src/WebApi/WebApi.csproj" } });
    expect(selectedBuildTarget(dotnet, [dotnet], "/repo")).toEqual({
      cmake: null,
      target: "/repo/src/WebApi/WebApi.csproj",
      name: "WebApi",
    });

    const unreal = cfg({ name: "Game (Editor)", kind: "unreal", args: ["/repo/Game.uproject", "-log"] });
    expect(selectedBuildTarget(unreal, [unreal], "/repo")).toEqual({ cmake: null, target: "/repo", name: null });

    const cargo = cfg({ name: "cargo run", kind: "cargo", cwd: "crates/cli" });
    expect(selectedBuildTarget(cargo, [cargo], "/repo")).toEqual({
      cmake: null,
      target: "/repo/crates/cli",
      name: "cargo run",
    });

    const go = cfg({ name: "go run", kind: "go", cwd: "cmd/server" });
    expect(selectedBuildTarget(go, [go], "/repo")).toEqual({
      cmake: null,
      target: "/repo/cmd/server",
      name: "go run",
    });
  });

  it("keeps CMake target resolution and hides script configurations", () => {
    const build = cfg({
      id: "cmake:release:hello:build",
      name: "Build hello",
      kind: "cmake",
      command: "cmake",
      args: ["--build", "release", "--target", "hello"],
    });
    const app = cfg({
      id: "cmake:release:hello",
      name: "hello [Release]",
      kind: "cmake-application",
      beforeLaunch: [{ kind: "build", target: build.id }],
    });
    expect(selectedBuildTarget(app, [build, app], "/repo")).toEqual({
      cmake: build.id,
      target: null,
      name: "hello [Release]",
    });
    expect(selectedBuildTarget(undefined, [build, app], "/repo")).toEqual({
      cmake: build.id,
      target: null,
      name: null,
    });

    const script = cfg({ name: "dev", kind: "npm", command: "pnpm", args: ["dev"] });
    expect(selectedBuildTarget(script, [script], "/repo")).toEqual({
      cmake: null,
      target: null,
      name: null,
    });
  });
});

describe("attachedModule", () => {
  const task = (name: string) => ({ name, group: "application", description: null });
  const project = (path: string, dir: string, ...tasks: string[]) => ({
    path,
    name: path,
    dir,
    buildFile: null,
    tasks: tasks.map(task),
  });
  const build = (dir: string): GradleModel => {
    const at = (sub: string) => [dir, sub].filter(Boolean).join("/");
    return {
      ...GRADLE,
      dir,
      projects: [
        project(":", dir, "clean"),
        project(":app", at("app"), "run", "test", "clean"),
        project(":lib", at("lib"), "test", "clean"),
      ],
    };
  };
  const attached = (overrides: Partial<RunConfig>, ...gradle: GradleModel[]) => {
    useBuildModel.setState({ model: { gradle, maven: null } as never });
    try {
      return attachedModule(cfg({ kind: "gradle", command: "./gradlew", ...overrides }), "/repo", gradle);
    } finally {
      useBuildModel.setState({ model: null });
    }
  };

  it("finds the Gradle project whose task starts the JVM", () => {
    expect(attached({ args: [":app:run"] }, build(""))).toEqual({ module: "/repo/app", test: false, gradle: true });
    expect(attached({ args: ["clean", "run"] }, build(""))).toEqual({ module: "/repo/app", test: false, gradle: true });
    expect(attached({ args: [":lib:test", "--tests", "a.B"] }, build(""))).toEqual({
      module: "/repo/lib",
      test: true,
      gradle: true,
    });
    // Of two builds side by side, the one it runs in.
    expect(attached({ cwd: "b", args: [":app:run"] }, build("a"), build("b")).module).toBe("/repo/b/app");
    // An Application that Gradle runs names its module.
    expect(attached({ module: "", args: [":openideaRun"] }, build("")).module).toBe("/repo");
  });

  it("takes the whole build when several projects run the task", () => {
    const whole = { module: "/repo", nested: true, gradle: true };
    expect(attached({ args: ["test"] }, build(""))).toEqual({ ...whole, test: true });
    expect(attached({ args: ["check"] }, build(""))).toEqual({ ...whole, test: true });
    expect(attached({ args: [":app:run", ":lib:test"] }, build(""))).toEqual({ ...whole, test: true });
    expect(attached({ args: ["runServer", "-x", "check"] }, build(""))).toEqual({ ...whole, test: false });
    // Not the build next to it, whose errors would stop the reload.
    const b = { ...whole, module: "/repo/b", test: true };
    expect(attached({ cwd: "b", args: ["test"] }, build("a"), build("b"))).toEqual(b);
    // No build holds the folder: the project.
    expect(attached({ kind: "maven", command: "mvn", args: ["test"] }, build("a"), build("b")).module).toBeNull();
  });

  it("counts modules outside the folder of their build, and workspace projects outside the window's", () => {
    const shared = build("");
    shared.projects = [project(":", "", "clean"), project(":lib", "/shared/lib", "test")];
    useBuildModel.setState({ model: { gradle: [shared], maven: null } as never });
    expect(modulesRunFrom("/repo", "/repo")).toEqual({ module: "/repo", nested: true });
    expect(moduleOutputDirs("/repo", "/repo")).toEqual(["/repo/build/classes", "/shared/lib/build/classes"]);
    // Two projects beside a workspace folder that holds neither.
    useBuildModel.setState({ model: { gradle: [build("/a"), build("/b")], maven: null } as never });
    expect(modulesRunFrom("/work", "/work")).toEqual({ module: null, nested: true });
    useBuildModel.setState({ model: null });
    expect(modulesRunFrom("/repo", "/repo")).toEqual({ module: "/repo", nested: false });
  });

  it("takes the folder of a run in a module without others below it", () => {
    expect(attached({ kind: "maven", command: "mvn", args: ["test"], cwd: "app" }, build(""))).toEqual({
      module: "/repo/app",
      nested: false,
      test: true,
      gradle: false,
    });
    expect(attached({ kind: "shell", command: "./mvnw", args: ["test"] }, build(""))).toMatchObject({
      module: "/repo",
      nested: true,
      test: true,
    });
    expect(attached({ kind: "maven", command: "mvn", args: ["exec:java", "-pl", "app"] }, build("")).module).toBe(
      "/repo/app",
    );
    // Tomcat deploys the module it runs from.
    expect(attached({ kind: "tomcat", cwd: "" }, build("")).module).toBe("/repo");
  });
});
