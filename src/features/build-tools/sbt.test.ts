import { describe, expect, it } from "vitest";
import type { RunConfig, SbtBuild } from "@/platform/ipc";
import { sbtChildren, sbtIcon, sbtLabel, sbtNodeConfig, sbtRoots, sbtTaskConfig, type SbtNode } from "./sbt";

const build: SbtBuild = {
  dir: "",
  command: "sbt",
  version: "1.10.7",
  projects: [
    { id: "root", dir: "", root: true },
    { id: "core", dir: "core", root: false },
    { id: "web-app", dir: "modules/web", root: false },
  ],
};

const saved = (cwd: string | null, kind = "sbt"): RunConfig => ({
  id: `c-${kind}-${cwd}`,
  name: "sbt run",
  kind,
  command: "sbt",
  args: ["run"],
  cwd,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
});

const labels = (nodes: SbtNode[] | undefined) => nodes?.map(sbtLabel);

describe("sbt tree", () => {
  it("lists the root project with its tasks, run configurations and the other projects", () => {
    const [root] = sbtRoots([build]);
    const kids = sbtChildren(root!, [saved(null), saved("other"), saved(null, "gradle")]);
    expect(labels(kids)).toEqual(["Tasks", "Run Configurations", "core", "web-app"]);
    expect(labels(sbtChildren(kids![1]!, []))).toEqual(["sbt run"]);
    expect(labels(sbtChildren(kids![0]!, []))).toContain("compile");
    // A subproject has only its tasks.
    expect(labels(sbtChildren(kids![2]!, []))).toEqual(["Tasks"]);
    expect(labels(sbtChildren(root!, []))).toEqual(["Tasks", "core", "web-app"]);
  });

  it("lists a project's resolved libraries under a Dependencies node", () => {
    const synced: SbtBuild = {
      ...build,
      projects: [
        { id: "root", dir: "", root: true },
        {
          id: "core",
          dir: "core",
          root: false,
          dependencies: [
            { group: "org.scala-lang", name: "scala-library", version: "2.13.16" },
            { group: "io.github.java-diff-utils", name: "java-diff-utils", version: "4.12" },
          ],
        },
      ],
    };
    const [root] = sbtRoots([synced]);
    // Only the project with libraries gets the node, between its tasks and the other projects.
    expect(labels(sbtChildren(root!, []))).toEqual(["Tasks", "core"]);
    const core = sbtChildren(root!, [])!.find((n) => sbtLabel(n) === "core")!;
    const kids = sbtChildren(core, []);
    expect(labels(kids)).toEqual(["Tasks", "Dependencies"]);
    expect(sbtIcon(kids![1]!)).toBe("folder");
    const libs = sbtChildren(kids![1]!, []);
    expect(labels(libs)).toEqual([
      "org.scala-lang:scala-library:2.13.16",
      "io.github.java-diff-utils:java-diff-utils:4.12",
    ]);
    expect(sbtIcon(libs![0]!)).toBe("library");
    // A project synced before dependencies were read has none: no node.
    const plain = { kind: "project" as const, key: "k", build, project: build.projects[1]! };
    expect(labels(sbtChildren(plain, []))).toEqual(["Tasks"]);
  });

  it("runs root tasks unscoped and other projects' tasks scoped, several in one invocation", () => {
    expect(sbtTaskConfig(build, build.projects[0]!, ["test"])).toMatchObject({
      kind: "sbt",
      command: "sbt",
      args: ["test"],
      cwd: null,
      isTest: true,
    });
    const [root] = sbtRoots([{ ...build, dir: "svc", command: "./sbt" }]);
    const web = sbtChildren(root!, [])!.find((n) => sbtLabel(n) === "web-app")!;
    const tasks = sbtChildren(sbtChildren(web, [])![0]!, [])!;
    const config = sbtNodeConfig(tasks.filter((t) => ["clean", "package"].includes(sbtLabel(t))));
    expect(config).toMatchObject({
      name: "web-app [clean,package]",
      command: "./sbt",
      args: ["web-app/clean", "web-app/package"],
      cwd: "svc",
      isTest: false,
    });
  });
});
