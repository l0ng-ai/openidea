import { afterEach, expect, it } from "vitest";
import type { RunConfig } from "./ipc";
import { useBuildModel, withMavenRunnerToggles } from "./buildModel";

const config = (kind: string, args: string[], isTest = false) =>
  ({ id: "c", name: "mvn package", kind, command: "mvn", args, isTest }) as unknown as RunConfig;

afterEach(() => useBuildModel.setState({ mavenOffline: false, mavenSkipTests: false }));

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
  expect(withMavenRunnerToggles(config("maven", ["install", "-Dmaven.test.skip=true", "-o"])).args).toEqual([
    "install",
    "-Dmaven.test.skip=true",
    "-o",
  ]);
  const gradle = config("gradle", ["build"]);
  expect(withMavenRunnerToggles(gradle)).toBe(gradle);
});
