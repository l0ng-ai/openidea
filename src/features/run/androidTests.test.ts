import { afterEach, beforeEach, expect, it } from "vitest";
import { useAndroidModules } from "@/platform/android";
import type { AndroidModule, ProjectInfo, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { testConfigFor } from "./context";
import { detectRunTargets, targetConfig } from "./targets";
import { rerunFailedConfig } from "./testing/rerun";

const config: RunConfig = {
  name: "Gradle test",
  id: "gradle:test",
  kind: "gradle",
  command: "./gradlew",
  args: ["test", "--offline"],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
};
const app = {
  path: ":app",
  dir: "/repo/app",
  selected: "freeDebug",
  unitTestTask: ":app:testFreeDebugUnitTest",
  androidTestTask: ":app:connectedFreeDebugAndroidTest",
} as AndroidModule;
const src = "package com.example.notes\nclass ExampleTest {\n @Test fun checks() {}\n}";
const file = (set: string) => `app/src/${set}/kotlin/com/example/notes/ExampleTest.kt`;
const target = (set: string, kind = "test") => {
  const path = file(set);
  return targetConfig(
    detectRunTargets(src, path).find((t) => t.kind === kind)!,
    path,
    [config],
    src,
  );
};
const prefix = "-Pandroid.testInstrumentationRunnerArguments.class=";

beforeEach(() => {
  useProject.setState({ project: { root: "/repo" } as ProjectInfo });
  useAndroidModules.setState({ modules: [app] });
});
afterEach(() => {
  useProject.setState({ project: null });
  useAndroidModules.setState({ modules: [] });
});

it("filters the selected unit test task and retains Gradle options", () => {
  expect(target("test")?.args).toEqual([
    app.unitTestTask,
    "--offline",
    "--tests",
    "com.example.notes.ExampleTest.checks",
  ]);
  useAndroidModules.setState({ modules: [{ ...app, unitTestTask: ":app:testPaidReleaseUnitTest" }] });
  expect(target("testPaidRelease", "suite")?.args).toEqual([
    ":app:testPaidReleaseUnitTest",
    "--offline",
    "--tests",
    "com.example.notes.ExampleTest",
  ]);
});
it("uses the instrumentation runner filter for a file, class and method", async () => {
  const args = [app.androidTestTask, "--offline"];
  const cls = prefix + "com.example.notes.ExampleTest";
  expect(testConfigFor(file("androidTest"), [config], config, src)?.args).toEqual([...args, cls]);
  expect(target("androidTest", "suite")?.args).toEqual([...args, cls]);
  const method = target("androidTestFreeDebug")!;
  expect(method.args).toEqual([...args, cls + "#checks"]);
  expect((await rerunFailedConfig(method, [["com.example.notes.ExampleTest", "another"]]))?.args).toEqual([
    ...args,
    cls + "#another",
  ]);
});
it("does not fall back to the aggregate task for a variant without device tests", () => {
  useAndroidModules.setState({ modules: [{ ...app, androidTestTask: null }] });
  expect(target("androidTest")).toBeNull();
});
it("leaves ordinary JVM modules alone", () => {
  useAndroidModules.setState({ modules: [{ ...app, dir: "/repo/other" }] });
  expect(target("test")?.args).toEqual([":app:test", "--offline", "--tests", "com.example.notes.ExampleTest.checks"]);
});
