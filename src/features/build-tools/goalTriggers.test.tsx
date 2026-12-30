import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { BuildModel, MavenProject, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { runBuildStep, type BuildStep } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({ menu: vi.fn() }));
vi.mock("@/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui")>()),
  showContextMenu: mocks.menu,
}));

import { MavenView } from "./BuildToolView";
import { activate } from "./index";
import { DEFAULT_SETTINGS, readSettings, useBuild } from "./store";
import { mavenProjectKey, type GoalTrigger } from "./model";

function module(pom: string, artifactId: string, extra: Partial<MavenProject> = {}): MavenProject {
  return {
    pom,
    dir: pom.split("/").slice(0, -1).join("/"),
    groupId: "demo",
    artifactId,
    version: "1.0",
    packaging: "jar",
    displayName: artifactId,
    parent: null,
    modules: [],
    aggregated: false,
    plugins: [
      {
        groupId: "org.openapitools",
        artifactId: "openapi-generator-maven-plugin",
        version: "7.0.0",
        prefix: "openapi",
        goals: ["generate"],
      },
    ],
    dependencies: [],
    profiles: [],
    javaVersion: 21,
    sourceEncoding: null,
    command: "mvn",
    options: [],
    env: {},
    ...extra,
  };
}

const modelOf = (...projects: MavenProject[]): BuildModel => ({
  maven: { projects, profiles: [], syncedAt: 1, stale: false, syncError: null },
  gradle: [],
});

interface RunArg {
  config: RunConfig;
  temporary?: boolean;
  show?: boolean;
  signal?: AbortSignal;
  onExit: (code: number | null, stopped: boolean) => void;
}

const APP = "mvn:app/pom.xml";
const trigger = (phase: GoalTrigger["phase"], goal: string, project = APP): GoalTrigger => ({ phase, project, goal });

describe("Maven goals that run with the build", () => {
  let dispose: () => void = () => {};
  let offRun: () => void = () => {};
  let runs: RunArg[];
  let exit: (arg: RunArg) => void;

  beforeEach(() => {
    localStorage.clear();
    mocks.menu.mockReset();
    runs = [];
    exit = (arg) => arg.onExit(0, false);
    setContext("projectOpen", true);
    useProject.setState({ project: { root: "/p", trusted: true } as never });
    dispose = activate();
    offRun = registerAction({
      id: "run.runConfig",
      title: "Run",
      hidden: true,
      run: ({ arg }) => {
        runs.push(arg as RunArg);
        exit(arg as RunArg);
      },
    });
    act(() =>
      useBuild.setState({
        root: "/p",
        model: modelOf(module("app/pom.xml", "app")),
        settings: DEFAULT_SETTINGS,
        expanded: {
          maven: new Set([
            APP,
            `${APP}:lifecycle`,
            `${APP}:plugins`,
            `${APP}:plugins:org.openapitools:openapi-generator-maven-plugin`,
          ]),
          gradle: new Set(),
        },
      }),
    );
  });
  afterEach(() => {
    offRun();
    dispose();
    useProject.setState({ project: null });
    setContext("projectOpen", false);
  });

  const setTriggers = (...goalTriggers: GoalTrigger[]) =>
    act(() => useBuild.setState({ settings: { ...DEFAULT_SETTINGS, goalTriggers } }));
  const step = (extra: Partial<BuildStep> = {}) =>
    runBuildStep({
      when: "before",
      kind: "build",
      file: null,
      signal: new AbortController().signal,
      onProgress: () => {},
      ...extra,
    });
  const goals = () => runs.map((r) => r.config.args.join(" "));

  const menuItem = (row: HTMLElement, label: string) => {
    fireEvent.contextMenu(row);
    const items = mocks.menu.mock.lastCall?.[1] as { label?: string; checked?: boolean; run: () => void }[];
    return items.find((i) => i.label === label);
  };

  it("are chosen in the goal's menu, marked in the tree and kept for the project", () => {
    render(<MavenView />);
    const compile = () => screen.getByRole("treeitem", { name: /^compile/ });
    expect(menuItem(compile(), "Execute Before Build")?.checked).toBe(false);
    act(() => menuItem(compile(), "Execute Before Build")!.run());
    act(() => menuItem(compile(), "Execute After Rebuild")!.run());
    expect(compile().textContent).toContain("Before Build, After Rebuild");
    expect(readSettings("/p").goalTriggers).toEqual([
      trigger("beforeBuild", "compile"),
      trigger("afterRebuild", "compile"),
    ]);

    act(() => menuItem(screen.getByRole("treeitem", { name: "openapi:generate" }), "Execute After Build")!.run());
    expect(screen.getByRole("treeitem", { name: /^openapi:generate/ }).textContent).toContain("After Build");

    expect(menuItem(compile(), "Execute Before Build")?.checked).toBe(true);
    act(() => menuItem(compile(), "Execute Before Build")!.run());
    expect(compile().textContent).not.toContain("Before Build");
    expect(readSettings("/p").goalTriggers.map((t) => t.phase)).toEqual(["afterRebuild", "afterBuild"]);
  });

  it("are offered for goals only", () => {
    render(<MavenView />);
    expect(menuItem(screen.getByRole("treeitem", { name: "app" }), "Execute Before Build")).toBeUndefined();
  });

  it("run in the order they were added, for their own moment", async () => {
    setTriggers(
      trigger("beforeBuild", "openapi:generate"),
      trigger("afterBuild", "package"),
      trigger("beforeRebuild", "clean"),
      trigger("beforeBuild", "validate"),
    );
    const progress = vi.fn();
    expect(await step({ onProgress: progress })).toBe(true);
    expect(goals()).toEqual(["org.openapitools:openapi-generator-maven-plugin:7.0.0:generate", "validate"]);
    expect(progress.mock.calls).toEqual([["Running 'app [openapi:generate]'…"], ["Running 'app [validate]'…"]]);
    // No temporary configuration is left behind, and the Run window stays closed.
    expect(runs[0]).toMatchObject({ show: false, launch: "build-goals" });
    expect(runs[0]!.temporary).toBeUndefined();

    runs = [];
    await step({ when: "after", kind: "artifacts" });
    expect(goals()).toEqual(["package"]);
    runs = [];
    await step({ kind: "rebuild" });
    expect(goals()).toEqual(["clean"]);
    runs = [];
    await step({ when: "after", kind: "rebuild" });
    expect(goals()).toEqual([]);
  });

  it("fail the step at the first goal that fails or doesn't start", async () => {
    setTriggers(trigger("beforeBuild", "validate"), trigger("beforeBuild", "compile"));
    exit = (arg) => arg.onExit(1, false);
    await expect(step()).rejects.toThrow("Maven goal 'app [validate]' failed with exit code 1.");
    expect(goals()).toEqual(["validate"]);
    exit = (arg) => arg.onExit(null, false);
    await expect(step()).rejects.toThrow("Maven goal 'app [validate]' did not start");
  });

  it("cancel the step when a goal is stopped or the build is cancelled", async () => {
    setTriggers(trigger("beforeBuild", "validate"), trigger("beforeBuild", "compile"));
    exit = (arg) => arg.onExit(143, true);
    expect(await step()).toBe(false);
    expect(goals()).toEqual(["validate"]);

    runs = [];
    const build = new AbortController();
    exit = (arg) => {
      expect(arg.signal).toBe(build.signal);
      build.abort();
      arg.onExit(0, false);
    };
    expect(await step({ signal: build.signal })).toBe(false);
    expect(goals()).toEqual(["validate"]);

    // Cancelled before the process was there.
    const early = new AbortController();
    exit = (arg) => {
      early.abort();
      arg.onExit(null, false);
    };
    expect(await step({ signal: early.signal })).toBe(false);
  });

  it("skip a module or plugin goal the POM no longer has", async () => {
    setTriggers(
      trigger("beforeBuild", "compile", "mvn:gone/pom.xml"),
      trigger("beforeBuild", "openapi:generate"),
      trigger("beforeBuild", "validate"),
    );
    act(() => useBuild.setState({ model: modelOf(module("app/pom.xml", "app", { plugins: [] })) }));
    expect(await step()).toBe(true);
    expect(goals()).toEqual(["validate"]);
  });

  it("belong to the built project in a workspace", async () => {
    // The opened project's POMs have no `projectRoot`; a member can be inside another.
    const shop = module("pom.xml", "shop");
    const admin = module("/w/shop-admin/pom.xml", "shop-admin", { projectRoot: "/w/shop-admin" });
    const nested = module("/w/shop/tools/pom.xml", "tools", { projectRoot: "/w/shop/tools" });
    useProject.setState({
      project: { root: "/w/shop", workspace: { projects: ["/w/shop", "/w/shop-admin", "/w/shop/tools"] } } as never,
    });
    act(() => useBuild.setState({ root: "/w/shop", model: modelOf(shop, admin, nested) }));
    setTriggers(
      trigger("beforeBuild", "compile", mavenProjectKey(shop)),
      trigger("beforeBuild", "validate", mavenProjectKey(admin)),
      trigger("beforeBuild", "verify", mavenProjectKey(nested)),
    );
    const built = async (file: string | null) => {
      runs = [];
      await step({ file });
      return goals();
    };
    expect(await built("/w/shop-admin/src/A.java")).toEqual(["validate"]);
    expect(await built("/w/shop")).toEqual(["compile"]);
    expect(await built("/w/shop/tools/src/A.java")).toEqual(["verify"]);
    expect(await built(null)).toEqual(["compile", "validate", "verify"]);
  });

  it("wait for a build model that is still being read", async () => {
    setTriggers(trigger("beforeBuild", "validate"));
    act(() => useBuild.setState({ model: null, loading: true }));
    const running = step();
    await Promise.resolve();
    // A read another one replaced changes nothing.
    act(() => useBuild.setState({ configs: [] }));
    await Promise.resolve();
    expect(goals()).toEqual([]);
    act(() => useBuild.setState({ model: modelOf(module("app/pom.xml", "app")), loading: false }));
    expect(await running).toBe(true);
    expect(goals()).toEqual(["validate"]);

    act(() => useBuild.setState({ model: null, loading: true }));
    const failing = expect(step()).rejects.toThrow("cannot read pom.xml");
    await Promise.resolve();
    act(() => useBuild.setState({ loading: false, error: "cannot read pom.xml" }));
    await failing;

    act(() => useBuild.setState({ loading: true, error: null }));
    const build = new AbortController();
    const cancelled = step({ signal: build.signal });
    await Promise.resolve();
    build.abort();
    expect(await cancelled).toBe(false);

    // An untrusted project's model is never read.
    useProject.setState({ project: { root: "/p", trusted: false } as never });
    expect(await step()).toBe(true);
    expect(goals()).toEqual(["validate"]);
  });

  it("ignore saved settings that are not triggers", () => {
    const good = trigger("afterBuild", "verify");
    const save = (goalTriggers: unknown) =>
      localStorage.setItem("openidea.buildTools:/p", JSON.stringify({ goalTriggers }));
    save([null, "compile", { phase: "never", project: APP, goal: "x" }, { phase: "afterBuild" }, good]);
    expect(readSettings("/p").goalTriggers).toEqual([good]);
    save("compile");
    expect(readSettings("/p").goalTriggers).toEqual([]);
    localStorage.setItem("openidea.buildTools:/p", JSON.stringify({ basicPhasesOnly: false }));
    expect(readSettings("/p").goalTriggers).toEqual([]);
  });
});
