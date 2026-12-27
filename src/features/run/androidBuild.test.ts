import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ fsReadDir: vi.fn(), runApplySettings: vi.fn() }));
const run = vi.hoisted(() => ({ startRun: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  commands: ipc,
}));
vi.mock("./store", () => ({ startRun: run.startRun, useRun: { getState: () => ({ configs: [], selectedId: null }) } }));

import { useActions, type ActionContext } from "@/platform/actions";
import { useAndroidModules } from "@/platform/android";
import { useBuildModel } from "@/platform/buildModel";
import { setContext } from "@/platform/context";
import type { AndroidModule, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideNotificationService, useMenuSlotItems } from "@/workbench/contributions";
import { registerAndroidBuildActions } from "./androidBuild";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const invoke = (id: string) =>
  useActions
    .getState()
    .actions.get(id)!
    .run({} as ActionContext);
const started = () => run.startRun.mock.calls.map(([c]) => [c.cwd, c.command, ...c.args] as (string | null)[]);
const variant = (name: string, buildType: string, flavors: string[]) => ({ name, buildType, flavors });
const module = (path: string, dir: string, kind: string, selected: string, task: string): AndroidModule =>
  ({
    path,
    dir,
    kind,
    selected,
    assembleTask: `${path}:${task}`,
    variants: [variant("debug", "debug", []), variant("freeDemoRelease", "release", ["free", "demo"])],
  }) as AndroidModule;
const gradle = (dir: string, projects: string[]) => ({
  dir,
  command: `/p/${dir ? `${dir}/` : ""}gradlew`,
  projects: projects.map((p) => ({ dir: p, path: ":x" })),
});

let exitCode: number;
let files: Record<string, string[]>;
const notify = vi.fn();
let dispose: () => void;
beforeEach(() => {
  exitCode = 0;
  files = {};
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  useBuildModel.setState({ model: { gradle: [gradle("", ["app", "lib"])] } as never, gradleOffline: false });
  useAndroidModules.setState({
    modules: [
      module(":app", "/p/app", "application", "freeDemoRelease", "assembleFreeDemoRelease"),
      module(":lib", "/p/lib", "library", "debug", "assembleDebug"),
    ],
  });
  ipc.fsReadDir.mockImplementation((dir: string) =>
    ok((files[dir] ?? []).map((name) => ({ name, path: `${dir}/${name}` }))),
  );
  ipc.runApplySettings.mockImplementation((configs: RunConfig[]) => ok(configs));
  run.startRun.mockImplementation(async (_c, _r, _b, options: { onExit: (code: number, stopped: boolean) => void }) => {
    setTimeout(() => options.onExit(exitCode, false));
    return {};
  });
  provideNotificationService({ notify } as never);
  dispose = registerAndroidBuildActions();
});
afterEach(() => {
  dispose();
  vi.clearAllMocks();
  setContext("androidProject", false);
  useProject.setState({ project: null });
  useAndroidModules.setState({ modules: [] });
  useBuildModel.setState({ model: null, gradleOffline: false });
});

it("builds the APK of the application's selected variant and names the file", async () => {
  files["/p/app/build/outputs/apk/freeDemo/release"] = ["app-free-demo-release.apk", "output-metadata.json"];
  await invoke("android.build.apk");
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  expect(started()).toEqual([[null, "/p/gradlew", ":app:assembleFreeDemoRelease"]]);
  expect(notify.mock.calls[0]![0]).toMatchObject({
    level: "info",
    title: "APK built",
    body: "/p/app/build/outputs/apk/freeDemo/release/app-free-demo-release.apk",
  });
});

it("builds the App Bundle of the variant, offline when Gradle is", async () => {
  useBuildModel.setState({ gradleOffline: true });
  files["/p/app/build/outputs/bundle/freeDemoRelease"] = ["app-free-demo-release.aab"];
  await invoke("android.build.bundle");
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  expect(started()).toEqual([[null, "/p/gradlew", ":app:bundleFreeDemoRelease", "--offline"]]);
  expect(notify.mock.calls[0]![0].body).toBe("/p/app/build/outputs/bundle/freeDemoRelease/app-free-demo-release.aab");
});

it("runs each Gradle build with its own wrapper and stops after a failure", async () => {
  useBuildModel.setState({ model: { gradle: [gradle("one", ["one/app"]), gradle("two", ["two/app"])] } as never });
  useAndroidModules.setState({
    modules: [
      module(":app", "/p/one/app", "application", "debug", "assembleDebug"),
      module(":app", "/p/two/app", "application", "debug", "assembleDebug"),
    ],
  });
  await invoke("android.clean");
  await vi.waitFor(() => expect(started()).toHaveLength(2));
  expect(started()).toEqual([
    ["one", "/p/one/gradlew", "clean"],
    ["two", "/p/two/gradlew", "clean"],
  ]);

  run.startRun.mockClear();
  exitCode = 1;
  await invoke("android.build.apk");
  await vi.waitFor(() => expect(started()).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 10));
  expect(started()).toHaveLength(1);
  expect(notify).not.toHaveBeenCalled();
});

it("says so when no module builds an application", async () => {
  useAndroidModules.setState({ modules: [module(":lib", "/p/lib", "library", "debug", "assembleDebug")] });
  await invoke("android.build.apk");
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  expect(notify.mock.calls[0]![0].level).toBe("warning");
  expect(run.startRun).not.toHaveBeenCalled();
});

it("lists Build › Android only in Android projects", () => {
  const listed = () => (useMenuSlotItems.getState().slots.androidBuild ?? []).map((i) => i.label);
  expect(listed()).toEqual([]);
  setContext("androidProject", true);
  expect(listed()).toEqual(["Build APK", "Build App Bundle", "Clean Project"]);
  setContext("androidProject", false);
  expect(listed()).toEqual([]);
});
