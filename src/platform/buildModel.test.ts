import { afterEach, expect, it } from "vitest";
import type { RunConfig } from "./ipc";
import { useBuildModel, withGradleTestRun, withMavenRunnerToggles } from "./buildModel";

const config = (kind: string, args: string[], isTest = false) =>
  ({ id: "c", name: "mvn package", kind, command: "mvn", args, isTest }) as unknown as RunConfig;

afterEach(() => useBuildModel.setState({ mavenOffline: false, mavenSkipTests: false, model: null }));

it("applies the Maven tool window's Skip Tests and Offline toggles to a saved Maven configuration", () => {
  const saved = config("maven", ["package"]);
  expect(withMavenRunnerToggles(saved)).toBe(saved);

  useBuildModel.setState({ mavenSkipTests: true, mavenOffline: true });
  expect(withMavenRunnerToggles(saved).args).toEqual(["package", "-o", "-DskipTests"]);
  expect(saved.args).toEqual(["package"]);
  expect(withMavenRunnerToggles(config("maven", ["test"], true)).isTest).toBe(false);
});

it("leaves configurations that decide for themselves and other kinds alone", () => {
  useBuildModel.setState({ mavenSkipTests: true, mavenOffline: true });
  // A test run asks for its tests explicitly.
  const tests = config("maven", ["test", "-Dtest=FooTest", "-DskipTests=false", "--offline"], true);
  expect(withMavenRunnerToggles(tests)).toBe(tests);
  // Offline is added to it, and it stays a test run.
  const online = config("maven", ["test", "-DskipTests=false"], true);
  expect(withMavenRunnerToggles(online)).toMatchObject({ args: [...online.args, "-o"], isTest: true });
  const skipped = config("maven", ["test", "-Dmaven.test.skip=true"], true);
  expect(withMavenRunnerToggles(skipped)).toMatchObject({ args: [...skipped.args, "-o"], isTest: false });
  expect(withMavenRunnerToggles(config("maven", ["install", "-Dmaven.test.skip=true", "-o"])).args).toEqual([
    "install",
    "-Dmaven.test.skip=true",
    "-o",
  ]);
  const gradle = config("gradle", ["build"]);
  expect(withMavenRunnerToggles(gradle)).toBe(gradle);
});

it("runs a Gradle configuration of a Test task of any name as a test run", () => {
  const project = (path: string, testTasks: string[]) => ({
    path,
    testTasks: testTasks.map((name) => ({ name, sourceFolders: [] })),
  });
  useBuildModel.setState({
    model: { gradle: [{ projects: [project(":", []), project(":api", ["unitTests"])] }] } as never,
  });
  const isTest = (...args: string[]) => withGradleTestRun(config("gradle", args)).isTest;
  expect(isTest("checkstyleMain", "checkstyleTest", ":api:unitTests")).toBe(true);
  expect(isTest("unitTests")).toBe(true);
  expect(isTest(":core:unitTests")).toBe(false);
  expect(isTest("checkstyleMain")).toBe(false);
  expect(isTest("clean", "build")).toBe(true);
  expect(isTest(":app:testDebugUnitTest")).toBe(true);
  // Left out of the run.
  expect(isTest("checkstyleMain", "-x", ":api:unitTests")).toBe(false);
  expect(isTest("checkstyleMain", "--exclude-task", "unitTests")).toBe(false);
  // A shell configuration running the wrapper.
  const wrapper = { ...config("shell", [":api:unitTests"]), command: "./gradlew" };
  expect(withGradleTestRun(wrapper).isTest).toBe(true);
  const maven = config("maven", ["test"]);
  expect(withGradleTestRun(maven)).toBe(maven);
});
