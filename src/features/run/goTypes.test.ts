import { describe, expect, it } from "vitest";
import { useProject } from "@/platform/project";
import { mainConfigFor } from "./context";
import { goBuildType, goTestType } from "./goTypes";
import { formParams, newConfigOfType, withParams } from "./types";

describe("Go configurations", () => {
  it("keeps build arguments and program arguments separate and persists the argv", () => {
    const c = newConfigOfType(goBuildType, []);
    const edited = withParams(
      c,
      {
        ...c.params,
        target: "./cmd/app",
        toolArgs: '-tags "demo other" -race',
        programArgs: 'hello "two words"',
        module: "app",
      },
      goBuildType,
    );
    expect(edited.args).toEqual(["build", "-tags", "demo other", "-race", "./cmd/app"]);
    expect(JSON.parse(edited.params!.programArgv!)).toEqual(["hello", "two words"]);
    expect(edited.isTest).toBe(false);
  });
  it("test configs use the existing Go kind and put test-binary flags after -args", () => {
    const c = newConfigOfType(goTestType, []);
    const test = withParams(
      c,
      { ...c.params, pattern: "^TestOne$", toolArgs: "-race", programArgs: "-test.short" },
      goBuildType,
    );
    expect(test.kind).toBe("go");
    expect(test.isTest).toBe(true);
    expect(test.args).toEqual(["test", "-race", "-run", "^TestOne$", ".", "-args", "-test.short"]);
  });
  it("offers existing detected configs the form without rewriting old saved command lines", () => {
    const c = { ...newConfigOfType(goBuildType, []), params: {}, args: ["run", "."] };
    expect(formParams(c, goBuildType)).toMatchObject({ goKind: "build", runAfterBuild: "true", target: "." });
    expect(c.args).toEqual(["run", "."]);
    expect(formParams({ ...c, args: ["run", "-tags", "old", "."] }, goBuildType)).toBeNull();
  });

  it("keeps each entry point's own Air settings for a gutter run", () => {
    const c = newConfigOfType(goBuildType, []);
    const api = withParams(
      c,
      { ...c.params, module: "app", target: "./cmd/api", airMode: "always", airConfig: "api.toml" },
      goBuildType,
    );
    const worker = withParams(
      { ...c, id: "worker" },
      { ...c.params, module: "app", target: "./cmd/worker", airMode: "off" },
      goBuildType,
    );
    const raw = {
      ...api,
      args: ["run", "./cmd/api"],
      cwd: "app",
      params: { airMode: "always", airConfig: "api.toml" },
    };
    const nested = { ...api, id: "nested", params: { ...api.params, module: "app/nested", airMode: "off" } };
    expect(mainConfigFor("app/nested/cmd/api/main.go", [api, nested])).toEqual(nested);
    expect(mainConfigFor("app/cmd/api/main.go", [nested, api])).toEqual(api);
    const detected = {
      ...worker,
      id: "go:run:worker:app",
      detected: true,
      args: ["run", "./cmd/worker"],
      cwd: "app",
      params: {},
    };
    const main = "app/cmd/worker/main.go";
    expect(mainConfigFor(main, [detected, api, worker])).toEqual(worker);
    expect(mainConfigFor(main, [detected, { ...worker, target: "ssh" }])).toEqual(detected);
    expect(mainConfigFor(main, [detected, { ...worker, params: { ...worker.params, airMode: "" } }])).toEqual(detected);
    const member = { ...worker, id: "workspace:key:user:worker", detected: true };
    expect(mainConfigFor(main, [detected, member])).toEqual(member);
    expect(mainConfigFor(main, [detected, member, worker])).toEqual(member);
    for (const first of [api, raw]) {
      expect(mainConfigFor("app/cmd/worker/main.go", [first, worker])).toEqual(worker);
      expect(mainConfigFor("app/cmd/api/main.go", [worker, first])).toEqual(first);
      const other = mainConfigFor("app/cmd/other/main.go", [first])!;
      expect(other.args).toContain("./cmd/other");
      expect(other.params?.airMode).toBeUndefined();
      expect(other.params?.airConfig).toBeUndefined();
    }
  });

  it("respects Air overrides on flagged Go commands and explicit file or directory targets", () => {
    const c = newConfigOfType(goBuildType, []);
    const make = (scope: string, target: string) =>
      withParams(c, { ...c.params, scope, target, airMode: "off" }, goBuildType);
    const raw = {
      ...c,
      args: ["run", "-tags", "dev", "-race", "./cmd/worker", "./cmd/api"],
      params: { airMode: "off" },
    };
    const detected = { ...c, id: "go:run:worker", detected: true, args: ["run", "./cmd/worker"], params: {} };
    for (const worker of [
      raw,
      { ...raw, args: ["run", "--race", "./cmd/worker", "./cmd/api"] },
      { ...raw, args: ["run", "cmd/worker/main.go"] },
      make("file", "cmd/worker/helper.go|./cmd/worker/main.go"),
      make("directory", "cmd/worker"),
      make("directory", "./cmd/worker/"),
      make("directory", "cmd\\worker"),
    ]) {
      expect(mainConfigFor("cmd/worker/main.go", [detected, worker])).toEqual(worker);
      expect(mainConfigFor("cmd/api/main.go", [worker])?.params?.airMode).toBeUndefined();
    }
    for (const other of [
      make("file", "cmd/worker/other.go"),
      make("directory", "cmd/worker2"),
      make("directory", "cmd/worker/child"),
      make("package", "./cmd/api|./cmd/worker"),
      { ...raw, args: ["run", "./cmd/api", "./cmd/worker"] },
      { ...raw, args: ["run", "-C", "cmd/api", "./cmd/worker"] },
    ]) {
      expect(mainConfigFor("cmd/worker/main.go", [detected, other])).toEqual(detected);
    }
  });

  it("matches absolute Go targets within the active project only", () => {
    const { project, settings } = useProject.getState();
    useProject.setState({ project: { root: "/repo", name: "repo", trusted: true, isGit: false, settings: {} } });
    try {
      const c = newConfigOfType(goBuildType, []);
      const detected = { ...c, id: "go:run:api", detected: true, args: ["run", "./cmd/api"], params: {}, cwd: "app" };
      for (const scope of ["file", "directory"]) {
        const make = (root: string) => {
          const target = root + "/app/cmd/api" + (scope === "file" ? "/main.go" : "");
          return withParams(c, { ...c.params, scope, target, module: "app", airMode: "always" }, goBuildType);
        };
        const local = make("/repo");
        expect(mainConfigFor("app/cmd/api/main.go", [detected, make("/repo2"), local])).toEqual(local);
      }
      useProject.setState({ settings: { run: { defaultTarget: "ssh" } } });
      const remote = withParams(c, { ...c.params, target: "./cmd/api", module: "app", airMode: "off" }, goBuildType);
      expect(mainConfigFor("app/cmd/api/main.go", [detected, remote])).toEqual(detected);
    } finally {
      useProject.setState({ project, settings });
    }
  });
});
