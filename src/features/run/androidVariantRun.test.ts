import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { followsVariant, withChosenVariant } from "./androidVariantRun";
import { testConfigFor } from "./context";
import { jvmTestConfig } from "./application";
import { jdwpLaunch } from "./javaDebug";
import { upsertConfig } from "./configs";
import { rerunFailed, rerunSession, resetRuns, runtime, startRun, useRun } from "./store";

const VARIANTS = ["FreeDebug", "FreeRelease", "PaidDebug", "PaidRelease"];
const task = (variant: string) => `test${variant}UnitTest`;
const sets = (variant: string) => {
  const [, flavor, type] = /^(Free|Paid)(Debug|Release)$/.exec(variant)!;
  return ["test", `test${flavor}`, `test${type}`, `test${variant}`].map((s) => `app/src/${s}/kotlin`);
};

/** The model after choosing the first of `order`; the variants without unit tests are left out. */
function choose(...order: string[]) {
  const testTasks = order.map((v) => ({ name: task(v), sourceFolders: sets(v) }));
  const projects = [
    { path: ":app", name: "app", dir: "app", android: true, testTasks },
    { path: ":jvm", name: "jvm", dir: "jvm", testTasks: [{ name: "testFastUnitTest", sourceFolders: [] }] },
  ];
  useBuildModel.setState({ model: { maven: null, sbt: [], gradle: [{ dir: "", projects }] } } as never);
}

const gradleTest: RunConfig = {
  id: "gradle:test",
  name: "gradle test",
  kind: "gradle",
  command: "./gradlew",
  args: ["test"],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
};
/** As the gutter makes it for `demo.TierTest` in `app/src/<set>`. */
const gutter = (set = "test") =>
  jvmTestConfig(testConfigFor(`app/src/${set}/kotlin/demo/TierTest.kt`, [gradleTest])!, "demo.TierTest", "known")!;
type Find = NonNullable<Parameters<typeof withChosenVariant>[1]>;
const none: Find = async () => [];
/** An index holding the class `Name` at each `app/…` path. */
const only =
  (...classes: [name: string, path: string][]): Find =>
  async (names, folder) => {
    expect(folder).toBe("/work/app");
    return classes.filter(([name]) => names.includes(name)).map(([name, path]) => ({ name, path: `/work/${path}` }));
  };
const taskOf = async (config: RunConfig, find: Find = none) => (await withChosenVariant(config, find)).args[0];

beforeEach(() => {
  resetRuns();
  provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify: () => undefined });
  useProject.setState({ project: { root: "/work" } } as never);
  choose(...VARIANTS);
});

describe("running an Android unit test again after choosing another variant", () => {
  it("uses the chosen variant's task and keeps the filters and options", async () => {
    const config = { ...gutter(), args: ["--offline", ...gutter().args] };
    choose("PaidRelease", "PaidDebug", "FreeRelease", "FreeDebug");
    expect((await withChosenVariant(config)).args).toEqual([
      "--offline",
      ":app:testPaidReleaseUnitTest",
      "--tests",
      "demo.TierTest.known",
    ]);
  });

  it("uses the closest variant when the chosen one has no unit tests", async () => {
    const config = gutter();
    // `paidRelease` with AGP 9.
    choose("PaidDebug", "FreeDebug");
    expect(await taskOf(config)).toBe(":app:testPaidDebugUnitTest");
  });

  it("keeps a variant holding a flavor's own folder", async () => {
    const config = gutter("testPaid");
    expect(config.args[0]).toBe(":app:testPaidDebugUnitTest");
    choose("FreeRelease", "FreeDebug", "PaidRelease", "PaidDebug");
    expect(await taskOf(config)).toBe(":app:testPaidReleaseUnitTest");
    choose("PaidRelease", "PaidDebug", "FreeRelease", "FreeDebug");
    expect(await taskOf(config)).toBe(":app:testPaidReleaseUnitTest");
  });

  it("sends named tests only another variant holds to the closest one holding them all", async () => {
    const folder = { ...gutter(), id: "context:dir:gradle:test:app/src/test/kotlin" };
    const named = {
      ...folder,
      args: [folder.args[0]!, "--tests", "demo.SharedTest.a", "--tests", "demo.FreeTest$In.b"],
    };
    // The file need not be named after the class.
    const find = only(
      ["SharedTest", "app/src/test/kotlin/demo/SharedTest.kt"],
      ["FreeTest", "app/src/testFree/kotlin/demo/Cases.kt"],
    );
    choose("PaidRelease", "PaidDebug", "FreeRelease", "FreeDebug");
    expect(await taskOf(named, find)).toBe(":app:testFreeReleaseUnitTest");
    // A class each flavor has its own copy of runs with the chosen one.
    const both = only(
      ["FreeTest", "app/src/testPaid/kotlin/demo/FreeTest.kt"],
      ["FreeTest", "app/src/testFree/kotlin/demo/FreeTest.kt"],
    );
    expect(await taskOf(named, both)).toBe(":app:testPaidReleaseUnitTest");
    // Another package's class of that name does not count.
    const other = only(
      ["FreeTest", "app/src/test/kotlin/other/FreeTest.kt"],
      ["FreeTest", "app/src/testFree/kotlin/demo/FreeTest.kt"],
    );
    expect(await taskOf(named, other)).toBe(":app:testFreeReleaseUnitTest");
    // Not found, or no index: the chosen variant.
    expect(await taskOf(named)).toBe(":app:testPaidReleaseUnitTest");
    expect(await taskOf(named, () => Promise.reject(new Error("no")))).toBe(":app:testPaidReleaseUnitTest");
  });

  it("leaves a configuration the user edited or saved, and other Gradle projects, alone", async () => {
    const config = gutter();
    const [saved] = upsertConfig([], { ...config, args: [":app:testFreeDebugUnitTest", "--info"] });
    const jvm = { ...config, args: [":jvm:testFastUnitTest"] };
    const excluded = { ...config, args: [":app:check", "-x", ":app:testFreeDebugUnitTest"] };
    choose("PaidRelease", "PaidDebug", "FreeRelease", "FreeDebug");
    expect(followsVariant(saved!)).toBe(false);
    const configs = [saved!, jvm, excluded, gradleTest];
    const runs = await Promise.all(configs.map((c) => withChosenVariant(c, none)));
    runs.forEach((run, i) => expect(run).toBe(configs[i]));
  });

  it("follows the variant in a saved JUnit configuration, whose task the form chose", async () => {
    const junit = { ...gutter(), id: "my-tests", kind: "junit", detected: false };
    choose("PaidRelease", "PaidDebug", "FreeRelease", "FreeDebug");
    expect(await taskOf(junit)).toBe(":app:testPaidReleaseUnitTest");
  });

  it("debugs with the same task", async () => {
    const config = gutter();
    choose("PaidRelease", "PaidDebug", "FreeRelease", "FreeDebug");
    const launch = jdwpLaunch(await withChosenVariant(config))!;
    expect(launch.args).toEqual([
      ":app:testPaidReleaseUnitTest",
      "--tests",
      "demo.TierTest.known",
      "-Dopenidea.run.debug=true",
    ]);
  });

  it("Rerun and Rerun Failed Tests do so in the same tab", async () => {
    const session = (await startRun(gutter()))!;
    const last = () => useRun.getState().sessions.find((s) => s.id === session.id)!.config.args;
    const finish = () =>
      useRun.setState({ sessions: useRun.getState().sessions.map((s) => ({ ...s, status: "finished" as const })) });
    expect(last()[0]).toBe(":app:testFreeDebugUnitTest");
    finish();
    choose("PaidRelease", "PaidDebug", "FreeRelease", "FreeDebug");
    rerunSession(session.id);
    await vi.waitFor(() => expect(last()[0]).toBe(":app:testPaidReleaseUnitTest"));
    runtime(session.id)!.tests!.apply([{ type: "result", path: ["demo.TierTest", "known"], status: "failed" }]);
    finish();
    choose("FreeRelease", "FreeDebug", "PaidRelease", "PaidDebug");
    expect(await rerunFailed(session.id)).toBe(true);
    await vi.waitFor(() => expect(last()).toEqual([":app:testFreeReleaseUnitTest", "--tests", "demo.TierTest.known"]));
  });
});
