import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GradleModel, MavenProject } from "@/platform/ipc";
import { useProject } from "@/platform/project";

const actions = vi.hoisted(() => ({ executeAction: vi.fn(async () => true) }));
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: actions.executeAction,
}));

import { gradleProjectKey } from "./model";
import { buildToolsRunAnything, projectKeyAt } from "./runAnything";
import { useBuild } from "./store";

const mavenProject = (pom: string, dir: string) => ({ pom, dir }) as MavenProject;

const gradle: GradleModel = {
  dir: "",
  projects: [
    { path: ":", name: "demo", dir: "", buildFile: "build.gradle.kts", tasks: [] },
    { path: ":app", name: "app", dir: "app", buildFile: "app/build.gradle.kts", tasks: [] },
    { path: ":libs:core", name: "core", dir: "libs/core", buildFile: null, tasks: [] },
  ],
  javaVersion: null,
  command: "/p/gradlew",
  env: {},
  syncedAt: 1,
  stale: false,
  syncError: null,
};

const tools: GradleModel = {
  ...gradle,
  dir: "tools",
  projects: [{ path: ":", name: "tools", dir: "tools", buildFile: "tools/build.gradle", tasks: [] }],
  command: "/p/tools/gradlew",
};

const key = (path: string, build = gradle) => gradleProjectKey(build, { path });

describe("Maven and Gradle lines typed in a terminal", () => {
  const project = useProject.getState().project;
  const { model, root } = useBuild.getState();
  const terminal = (cwd: string) => ({ cwd, env: {} });

  beforeEach(() => {
    actions.executeAction.mockClear();
    useProject.setState({ project: { root: "/p", name: "Demo", trusted: true, isGit: false, settings: {} as never } });
    useBuild.setState({ model: { maven: null, gradle: [gradle, tools] }, root: "/p" });
  });
  afterEach(() => {
    useBuild.setState({ model, root });
    useProject.setState({ project });
  });

  it("finds the Gradle subproject whose directory contains the terminal folder", () => {
    expect(projectKeyAt("gradle", "/p")).toBe(key(":"));
    expect(projectKeyAt("gradle", "/p/app")).toBe(key(":app"));
    expect(projectKeyAt("gradle", "/p/app/src/main")).toBe(key(":app"));
    expect(projectKeyAt("gradle", "/p/libs/core")).toBe(key(":libs:core"));
    expect(projectKeyAt("gradle", "/p/libs")).toBe(key(":"));
    expect(projectKeyAt("gradle", "/p/application")).toBe(key(":"));
    expect(projectKeyAt("gradle", "/p/tools/src")).toBe(key(":", tools));
    expect(projectKeyAt("gradle", "/elsewhere")).toBeNull();
    expect(projectKeyAt("gradle", "/p2")).toBeNull();
  });

  it("runs a Gradle line typed in a subproject folder in that subproject", async () => {
    const line = "./gradlew build";
    expect(buildToolsRunAnything.accepts!(line, terminal("/p/app"))).toBe(true);
    expect(await buildToolsRunAnything.execute!(line, terminal("/p/app"))).toBe(true);
    expect(actions.executeAction).toHaveBeenCalledWith(
      "run.runConfig",
      expect.objectContaining({ config: expect.objectContaining({ command: "/p/gradlew", args: [":app:build"] }) }),
    );
  });

  it("runs a Gradle line typed in a linked build's folder with that build's wrapper", async () => {
    expect(await buildToolsRunAnything.execute!("gradle check", terminal("/p/tools"))).toBe(true);
    expect(actions.executeAction).toHaveBeenCalledWith(
      "run.runConfig",
      expect.objectContaining({ config: expect.objectContaining({ command: "/p/tools/gradlew", args: ["check"] }) }),
    );
  });

  it("leaves a Gradle line typed outside the project to the shell", async () => {
    expect(buildToolsRunAnything.accepts!("gradle build", terminal("/elsewhere"))).toBe(false);
    expect(await buildToolsRunAnything.execute!("gradle build", terminal("/elsewhere"))).toBe(false);
    expect(actions.executeAction).not.toHaveBeenCalled();
  });

  it("still finds the Maven module for a Maven line", () => {
    useBuild.setState({
      model: {
        maven: {
          projects: [mavenProject("pom.xml", ""), mavenProject("core/pom.xml", "core")],
          profiles: [],
          syncedAt: null,
          stale: false,
          syncError: null,
        },
        gradle: [gradle],
      },
    });
    expect(projectKeyAt("maven", "/p/core/src")).toBe("core/pom.xml");
    expect(projectKeyAt("maven", "/p/app")).toBe("pom.xml");
    expect(projectKeyAt("maven", "/elsewhere")).toBeNull();
    expect(projectKeyAt("gradle", "/p/app")).toBe(key(":app"));
  });
});
